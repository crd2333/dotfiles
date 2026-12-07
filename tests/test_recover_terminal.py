import os
from pathlib import Path
import pty
import selectors
import signal
import subprocess
import sys
import tempfile
import unittest

RECOVER = Path(__file__).resolve().parents[1] / "zsh/lib/recover-terminal.py"
SESSION_ID = "12345678-1234-4234-8234-123456789abc"
AGENT = """
import ctypes
import fcntl
import signal
import sys

if ctypes.CDLL(None).prctl(15, b'agy', 0, 0, 0):
    sys.exit(1)
with open(sys.argv[1], 'a') as session:
    fcntl.flock(session, fcntl.LOCK_EX)
    print('ready', flush=True)
    signal.pause()
"""


@unittest.skipUnless(sys.platform == "linux" and hasattr(os, "pidfd_open"),
                     "requires Linux PTYs and pidfds")
class RecoverTerminalTests(unittest.TestCase):
    def command(self, *args):
        return subprocess.run([sys.executable, str(RECOVER), *map(str, args)],
                              capture_output=True, text=True, timeout=8)

    def start_agent(self, session, stdin):
        agent = subprocess.Popen([sys.executable, "-c", AGENT, str(session)],
                                 stdin=stdin, stdout=subprocess.PIPE, start_new_session=True)

        def cleanup():
            if agent.poll() is None:
                agent.kill()
            agent.wait(timeout=5)
            agent.stdout.close()

        self.addCleanup(cleanup)
        with selectors.DefaultSelector() as selector:
            selector.register(agent.stdout, selectors.EVENT_READ)
            self.assertTrue(selector.select(5), "test agent did not start")
            self.assertEqual(agent.stdout.readline(), b"ready\n")
        return agent

    def test_list_marks_destroyed_terminals_and_kill_accepts_either_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = Path(tmp) / "presence" / f"{SESSION_ID}.lock"
            session.parent.mkdir()
            for destroyed in (False, True):
                with self.subTest(destroyed=destroyed):
                    master_fd, slave_fd = pty.openpty()
                    with os.fdopen(master_fd, "rb") as master, os.fdopen(slave_fd, "rb") as slave:
                        agent = self.start_agent(session, slave)
                        slave.close()
                        if destroyed:
                            master.close()
                            listed = self.command("list")
                            self.assertEqual(listed.returncode, 0, listed.stderr)
                            row = next(line.split() for line in listed.stdout.splitlines()
                                       if line.split()[0] == str(agent.pid))
                            self.assertEqual(row[4:6], ["unrecoverable", SESSION_ID])
                        stopped = self.command("kill", agent.pid)
                        self.assertEqual(stopped.returncode, 0, stopped.stderr)
                        self.assertEqual(agent.wait(timeout=5), -signal.SIGTERM)


if __name__ == "__main__":
    unittest.main()
