#!/usr/bin/env python3
"""Find, reattach, or stop stranded Pi/agy terminals on Linux."""

import argparse
import ctypes
import errno
import fcntl
import json
import os
import pwd
import re
import select
import signal
import stat
import sys
import termios
import tty
from dataclasses import dataclass
from pathlib import Path

PROC = Path("/proc")
AGENTS = {"pi", "agy"}
SHELLS = {"bash", "zsh", "sh", "dash", "fish", "ksh", "tcsh", "csh"}
MOUSE_ON = b"\x1b[?1006h\x1b[?1002h"  # SGR encoding with wheel and button-motion events.
MOUSE_OFF = b"\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l"
SESSION_UUID = r"[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}"
AGY_LOCK = re.compile(rf"({SESSION_UUID})\.lock")
PI_SESSION = re.compile(rf"\d{{4}}-\d{{2}}-\d{{2}}T[\d-]+Z_({SESSION_UUID})\.jsonl")


@dataclass(frozen=True)
class Process:
    pid: int
    name: str
    parent: int
    session: int


@dataclass(frozen=True)
class Holder:
    process: Process
    fd: int


@dataclass
class Terminal:
    agent: Process
    pty: tuple[int, int] | None  # devpts filesystem device, PTY index
    session: int                 # Original terminal session leader (usually the shell)
    wrapper: Process | None
    holders: list[Holder]
    reason: str


def read_process(pid, uid):
    path = PROC / str(pid)
    if path.stat().st_uid != uid:
        return None
    line = (path / "stat").read_text(errors="replace")
    left, right = line.rsplit(")", 1)
    fields = right.split()
    if fields[0] in ("Z", "X"):
        return None
    return Process(pid, left.split("(", 1)[1], int(fields[1]), int(fields[3]))


def slave_key(pid):
    path = PROC / str(pid) / "fd/0"
    try:
        info = path.stat()
    except OSError:
        return None
    major = os.major(info.st_rdev)
    if stat.S_ISCHR(info.st_mode) and 136 <= major <= 143:
        return info.st_dev, (major - 136) * 256 + os.minor(info.st_rdev)
    return None


def master_key(pid, fd):
    base = PROC / str(pid)
    path = base / "fd" / str(fd)
    try:
        target = path.readlink()
        if target.name != "ptmx":
            return None
        # A legacy /dev/ptmx node lives on devtmpfs, not on the devpts mount.
        device = (base / "root/dev/pts").stat().st_dev if target == Path("/dev/ptmx") else path.stat().st_dev
        with (base / "fdinfo" / str(fd)).open() as stream:
            for line in stream:
                if line.startswith("tty-index:"):
                    return device, int(line.split()[1])
    except OSError:
        pass
    return None


def ancestors(process, processes):
    while (process := processes.get(process.parent)) is not None:
        yield process


def manager(holder, pty):
    process = holder.process
    if process.pid == os.getpid():
        return ""  # The FD was inherited by this invocation.
    if process.name.removeprefix("-") in SHELLS and holder.fd > 2:
        return ""  # A shell can inherit an idle duplicate from VS Code's pty host.
    try:
        args = (PROC / str(process.pid) / "cmdline").read_bytes().split(b"\0")
    except OSError:
        args = []
    if b"--type=ptyHost" in args:
        return "VS Code"
    if process.name.startswith(("tmux", "screen", "SCREEN", "sshd")):
        return process.name
    if (process.name.startswith("python") and holder.fd > 2 and len(args) > 1
            and args[1].endswith(b"/coding-agent-terminal.py")):
        return ""  # The link wrapper only relays its child's stdout to its own terminal.
    return process.name  # Do not compete with an unfamiliar PTY owner.


def discover(uid):
    processes = {}
    for path in PROC.iterdir():
        if path.name.isdecimal():
            try:
                process = read_process(int(path.name), uid)
            except OSError:  # The process exited, or /proc access is restricted.
                continue
            if process:
                processes[process.pid] = process
    agents = [p for p in processes.values() if p.name in AGENTS]
    agent_ptys = {p.pid: slave_key(p.pid) for p in agents}
    relays = {p.pid: [q for q in ancestors(p, processes) if q.name == "script"] for p in agents}
    outer_ptys = {q.pid: slave_key(q.pid) for wrappers in relays.values() for q in wrappers}
    masters = {pty: [] for pty in set(agent_ptys.values()) | set(outer_ptys.values()) if pty}
    if masters:
        for process in processes.values():
            try:
                for path in (PROC / str(process.pid) / "fd").iterdir():
                    key = master_key(process.pid, path.name)
                    if key in masters:
                        masters[key].append(Holder(process, int(path.name)))
            except OSError:
                continue
    terminals = {}
    for agent in sorted(agents, key=lambda p: p.pid):
        pty, session, wrapper = agent_ptys[agent.pid], agent.session, None
        for relay in relays[agent.pid]:
            outer = outer_ptys[relay.pid]
            if outer and outer != pty and any(h.process == relay for h in masters.get(pty, ())):
                pty, session, wrapper = outer, relay.session, relay
        holders = masters.get(pty, [])
        owners = sorted({name for h in holders if (name := manager(h, pty))})
        reason = ("no PTY on stdin" if not pty else
                  "no accessible PTY master" if not holders else
                  "managed by " + ", ".join(owners) if owners else "")
        terminals[agent.pid] = Terminal(agent, pty, session, wrapper, holders, reason)
    return terminals


def duplicate_fd(pid, fd):
    if pid == os.getpid():
        return os.dup(fd)
    try:
        getfd = ctypes.CDLL("libc.so.6", use_errno=True).pidfd_getfd
        pidfd = os.pidfd_open(pid)
    except AttributeError:
        raise RuntimeError("PID FD transfer requires Linux 5.6+ and Python/libc pidfd support") from None
    getfd.argtypes = (ctypes.c_int, ctypes.c_int, ctypes.c_uint)
    getfd.restype = ctypes.c_int
    try:
        result = getfd(pidfd, fd, 0)
        if result < 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))
        return result
    finally:
        os.close(pidfd)


def is_peer(master, pid):
    # Verify the actual slave even if the original holder used a different mount namespace.
    peer = fcntl.ioctl(master, getattr(termios, "TIOCGPTPEER", 0x5441),
                       os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        return os.path.samestat(os.fstat(peer), (PROC / str(pid) / "fd/0").stat())
    finally:
        os.close(peer)


def recovery_lock(home, pty):
    device, index = pty
    return home / ".cache/recover-terminal" / f"{device}-{index}"


def unavailable_reason(terminal, home):
    if terminal.pty is not None:
        try:
            with recovery_lock(home, terminal.pty).open("rb") as lock:
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return "this terminal is already attached via recover-terminal"
        except FileNotFoundError:
            pass
    return terminal.reason


def recovery_status(terminal, home):
    reason = unavailable_reason(terminal, home)
    if not reason:
        return "recoverable"
    if not terminal.pty or terminal.holders or reason != terminal.reason:
        return None  # Headless, managed, or already attached.
    # An unreadable or missing master alone is not proof that the PTY has gone away.
    pid = (terminal.wrapper or terminal.agent).pid
    try:
        target = (PROC / str(pid) / "fd/0").readlink()
    except OSError:
        return None
    if target.name == f"{terminal.pty[1]} (deleted)" and slave_key(pid) == terminal.pty:
        return "unrecoverable"
    return None


def session_ids(agent):
    proc = PROC / str(agent.pid)
    ids = set()
    try:
        for fd in (proc / "fd").iterdir():
            try:
                target = fd.readlink()
                if agent.name == "pi":
                    if match := PI_SESSION.fullmatch(target.name):
                        ids.add(match[1])
                elif target.parent.name == "presence" and (match := AGY_LOCK.fullmatch(target.name)):
                    info = (proc / "fdinfo" / fd.name).read_text()
                    if any(line.split()[2:6] == ["FLOCK", "ADVISORY", "WRITE", str(agent.pid)]
                           for line in info.splitlines() if line.startswith("lock:")):
                        ids.add(match[1])
            except OSError:
                continue
    except OSError:
        pass
    return ",".join(sorted(ids)) or "-"


def terminate_agent(pid, uid):
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise RuntimeError("safe termination requires Linux 5.3+ and Python pidfd support")
    # Pin the process before checking it so a recycled PID cannot receive the signal.
    pidfd = os.pidfd_open(pid)
    try:
        agent = read_process(pid, uid)
        if not agent or agent.name not in AGENTS:
            raise RuntimeError(f"PID {pid} is not a live Pi/agy process belonging to your user")
        ids = session_ids(agent)
        signal.pidfd_send_signal(pidfd, signal.SIGTERM)
        print(f"Sent SIGTERM to {agent.name} PID {pid} (session: {ids})")
    finally:
        os.close(pidfd)


def acquire(terminal):
    target_pid = (terminal.wrapper or terminal.agent).pid
    candidates = sorted(terminal.holders, key=lambda h: h.process.pid != os.getpid())
    denied = False
    for holder in candidates:
        try:
            fd = duplicate_fd(holder.process.pid, holder.fd)
        except OSError as error:
            if error.errno == errno.ENOSYS:
                raise RuntimeError("this kernel does not support pidfd_getfd") from None
            if error.errno in (errno.EPERM, errno.EACCES):
                denied = True
            continue
        try:
            if is_peer(fd, target_pid):
                return fd
        except OSError:
            pass
        os.close(fd)
    if denied:
        raise PermissionError("kernel denied access to the PTY master")
    raise RuntimeError("PTY changed or is no longer available; run 'recover-terminal list' again")


def pi_fullscreen(terminal, home):
    if terminal.agent.name != "pi":
        return False
    try:
        data = json.loads((home / ".pi/agent/settings.json").read_text())
        return data.get("tuiMode", "fullscreen") == "fullscreen"
    except (OSError, ValueError, AttributeError):
        return True


def attach(master, wrapper, restore_mouse):
    saved = termios.tcgetattr(0)
    pending = b""
    detaching = False

    def resize(*_):
        termios.tcsetwinsize(master, termios.tcgetwinsize(0))
        if wrapper:
            # An orphaned script(1) relay no longer gets SIGWINCH from the kernel.
            try:
                os.kill(wrapper.pid, signal.SIGWINCH)
            except ProcessLookupError:
                pass

    def leave(*_):
        raise SystemExit(0)

    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, leave)
    signal.signal(signal.SIGWINCH, resize)
    try:
        tty.setraw(0)
        if restore_mouse:
            # Restore the *new* emulator's mode without injecting any keystrokes into Pi.
            sys.stdout.buffer.write(MOUSE_ON)
            sys.stdout.buffer.flush()
        resize()
        while not detaching or pending:
            readers, writers, _ = select.select(
                [master] if detaching or pending else [0, master], [master] if pending else [], []
            )
            if 0 in readers:
                data = os.read(0, 4096)
                pending, detach_key, _ = data.partition(b"\x1d")  # Ctrl-]
                detaching = bool(detach_key) or not data
            if writers:
                try:
                    pending = pending[os.write(master, pending):]
                except BlockingIOError:
                    pass
            if master in readers:
                try:
                    data = os.read(master, 65536)
                except BlockingIOError:
                    continue
                if not data:
                    return
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
    except OSError as error:
        if error.errno != errno.EIO:  # An exited agent can leave a closed PTY slave.
            raise
    finally:
        try:
            termios.tcsetattr(0, termios.TCSANOW, saved)
        except termios.error:
            pass  # The new terminal may already have hung up.
        if restore_mouse:
            try:
                sys.stdout.buffer.write(MOUSE_OFF)
                sys.stdout.buffer.flush()
            except OSError:
                pass


def cwd_of(agent):
    try:
        return str((PROC / str(agent.pid) / "cwd").readlink())
    except OSError:
        return "?"


def show(terminals, home):
    rows = [(t, status) for t in terminals.values() if (status := recovery_status(t, home))]
    recoverable = sum(status == "recoverable" for _, status in rows)
    print(f"{recoverable} recoverable, {len(rows) - recoverable} unrecoverable (terminal destroyed)")
    if not rows:
        return
    print(f"{'PID':>8}  {'AGENT':5}  {'PTY':8}  {'SID':>8}  {'STATUS':13}  {'SESSION_ID':36}  CWD")
    for terminal, status in rows:
        agent = terminal.agent
        pty = f"pts/{terminal.pty[1]}"
        print(f"{agent.pid:8}  {agent.name:5}  {pty:8}  {terminal.session:8}  {status:13}  "
              f"{session_ids(agent):36}  {cwd_of(agent)}")


def main():
    parser = argparse.ArgumentParser(prog="recover-terminal", description=__doc__)
    parser.add_argument("target", nargs="?", default="list", metavar="list|kill|PID",
                        help="list recoverable and destroyed terminals (default), stop a Pi/agy process "
                             "with kill PID, or attach to PID (Ctrl-] detaches)")
    parser.add_argument("pid", nargs="?", type=int, metavar="PID", help="agent to stop (kill only)")
    args = parser.parse_args()
    target = args.target
    if target == "kill":
        if args.pid is None or not 0 < args.pid < 2**31:
            parser.error("kill requires a valid positive PID")
    elif args.pid is not None:
        parser.error("a second argument is only valid for kill PID")
    elif target != "list":
        try:
            pid = int(target)
        except ValueError:
            parser.error("expected 'list', 'kill PID', or a numeric PID")
    if sys.platform != "linux":
        parser.error("live process recovery requires Linux")
    uid = os.getuid()
    if uid == 0:
        uid = int(os.environ.get("SUDO_UID", uid))
    if target == "kill":
        terminate_agent(args.pid, uid)
        return
    account = pwd.getpwuid(uid)
    home = Path(account.pw_dir)
    terminals = discover(uid)
    if target == "list":
        show(terminals, home)
        return
    if pid not in terminals:
        parser.error("PID is not a live Pi/agy process belonging to your user; run 'recover-terminal list'")
    terminal = terminals[pid]
    if reason := unavailable_reason(terminal, home):
        raise RuntimeError(reason)
    if not (os.isatty(0) and os.isatty(1)):
        parser.error("run the recovery from an interactive terminal")
    try:
        fd = acquire(terminal)
    except PermissionError:
        if os.geteuid() == 0:
            raise
        # Use an absolute path so sudo does not need to find the helper on PATH.
        os.execlp("sudo", "sudo", "--", str(Path(__file__).resolve()), str(pid))
    try:
        if os.geteuid() == 0 and uid != 0:
            os.initgroups(account.pw_name, account.pw_gid)
            os.setgid(account.pw_gid)
            os.setuid(uid)
        if slave_key(os.getpid()) == terminal.pty:
            raise RuntimeError("open a separate terminal for the recovery")
        path = recovery_lock(home, terminal.pty)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with path.open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError("this terminal is already attached via recover-terminal") from None
            _, index = terminal.pty
            print(f"Attached to {terminal.agent.name} (PID {pid}, pts/{index}). Ctrl-] to detach.", flush=True)
            attach(fd, terminal.wrapper, restore_mouse=pi_fullscreen(terminal, home))
            print("\nDetached.", flush=True)
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError) as error:
        sys.exit(str(error))
