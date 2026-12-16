import errno
import importlib.util
import json
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unittest
import fcntl
from unittest.mock import patch
from urllib.parse import quote_from_bytes

ROOT = Path(__file__).resolve().parents[1]
WRAPPER = ROOT / "zsh/lib/coding-agent-terminal.py"
spec = importlib.util.spec_from_file_location("coding_agent_terminal", WRAPPER)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def link(target, end=b"\x1b\\", params=b""):
    return b"\x1b]8;" + params + b";" + target + end + "鹿与建筑".encode() + b"\x1b]8;;" + end


class Terminal:
    """Run a command in its own controlling terminal, never the user's terminal."""

    def __init__(self, argv, env):
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.execvpe(argv[0], argv, env)
        self.original = termios.tcgetattr(self.fd)
        self.resize(24, 80)
        self.output = b""
        self.status = None

    def resize(self, rows, cols):
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def read_until(self, marker=None):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if marker is not None and marker in self.output:
                return self.output
            if not select.select([self.fd], [], [], 0.1)[0]:
                continue
            try:
                data = os.read(self.fd, 65536)
            except OSError as exc:
                if exc.errno != errno.EIO:
                    raise
                data = b""
            if not data:
                if marker is not None:
                    raise AssertionError(f"Missing {marker!r}: {self.output!r}")
                _, self.status = os.waitpid(self.pid, 0)
                return self.output
            self.output += data
        raise AssertionError(f"Terminal timed out: {self.output!r}")

    def close(self):
        if self.status is None:
            try:
                os.killpg(self.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(self.pid, 0)
        os.close(self.fd)


class LinkTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.file = Path(self.temp.name) / "鹿 # ? % image.png"
        self.file.touch()
        self.path = os.fsencode(self.file)
        self.uri = b"vscode://vscode-remote/ssh-remote+yq31" + quote_from_bytes(self.path, safe="/").encode()

    def rewrite(self, chunks):
        rewriter = module.LinkRewriter("yq31")
        return b"".join(rewriter.feed(chunk) for chunk in chunks) + rewriter.finish()

    def test_both_terminators_params_and_every_chunk_boundary(self):
        for end in (b"\x07", b"\x1b\\"):
            source = b"\x1b[32m" + link(self.path, end, b"id=42") + b"\x1b[0m"
            expected = b"\x1b[32m" + link(self.uri + b":1", end, b"id=42") + b"\x1b[0m"
            for split in range(len(source) + 1):
                self.assertEqual(self.rewrite([source[:split], source[split:]]), expected)
            self.assertEqual(self.rewrite([bytes([c]) for c in source]), expected)

    def test_existing_line_and_column(self):
        for suffix in (b":42", b":42:7"):
            self.assertEqual(self.rewrite([link(self.path + suffix)]), link(self.uri + suffix))

    def test_extensionless_file(self):
        path = Path(self.temp.name) / "LICENSE"
        path.touch()
        self.assertTrue(module.LinkRewriter("yq31").target(os.fsencode(path)).endswith(b"/LICENSE:1"))

    def test_relative_files_and_locations_resolve_against_agent_directory(self):
        for relative, base in (
            (os.fsencode(self.file.name), self.temp.name),
            (b"./" + os.fsencode(self.file.name), self.temp.name),
            (b"../" + os.fsencode(self.file.name), str(Path(self.temp.name) / "subdir")),
        ):
            for suffix in (b"", b":42", b":42:7"):
                rewriter = module.LinkRewriter("yq31", cwd=base)
                source = link(relative + suffix)
                result = b"".join(rewriter.feed(bytes([c])) for c in source) + rewriter.finish()
                self.assertEqual(result, link(self.uri + (suffix or b":1")))

    def test_html_files_with_fragments_and_relative_paths(self):
        relative = b"local/runs/11.13-ref2va-storyboard-control/index.html"
        path = Path(self.temp.name) / os.fsdecode(relative)
        path.parent.mkdir(parents=True)
        path.touch()
        absolute = os.fsencode(path)
        uri = b"vscode://vscode-remote/ssh-remote+yq31" + absolute
        for target in (absolute, relative, b"./" + relative):
            for suffix, expected in ((b"", b":1"), (b"#round-3", b":1"),
                                     (b":42#round-3", b":42"), (b"#round-3:99", b":1")):
                with self.subTest(target=target, suffix=suffix):
                    rewriter = module.LinkRewriter("yq31", cwd=self.temp.name)
                    source = link(target + suffix)
                    result = b"".join(rewriter.feed(bytes([c])) for c in source) + rewriter.finish()
                    self.assertEqual(result, link(uri + expected))

    def test_missing_files_and_fragment_only_links_are_preserved(self):
        rewriter = module.LinkRewriter("yq31", cwd=self.temp.name)
        for target in (b"missing.html#round-3", b"#round-3", b"https://example.com/#round-3"):
            self.assertEqual(rewriter.target(target), target)

    def test_relative_directory_and_missing_file_are_preserved(self):
        rewriter = module.LinkRewriter("yq31", cwd=Path(self.temp.name).parent)
        self.assertEqual(rewriter.target(os.fsencode(Path(self.temp.name).name)),
                         os.fsencode(Path(self.temp.name).name))
        self.assertEqual(rewriter.target(b"missing.png"), b"missing.png")

    def test_explicit_uri_is_not_rewritten_even_if_matching_file_exists(self):
        directory = Path(self.temp.name) / "https:"
        directory.mkdir()
        (directory / "example.com").touch()
        rewriter = module.LinkRewriter("yq31", cwd=self.temp.name)
        self.assertEqual(rewriter.target(b"https://example.com"), b"https://example.com")

    def test_local_file_and_editor_uris_for_all_agents(self):
        encoded = quote_from_bytes(self.path, safe="/").encode()
        for prefix in (b"file://", b"file:", b"file://localhost", b"vscode://file",
                       b"vscode-insiders://file", b"cursor://file", b"windsurf://file"):
            for suffix, expected in ((b"", b":1"), (b"#L3", b":3"), (b"#L10-L20", b":10"),
                                     (b"?view=1#L8C2-L9C5", b":8:2"), (b":42:7", b":42:7")):
                with self.subTest(prefix=prefix, suffix=suffix):
                    source = link(prefix + encoded + suffix, params=b"id=42")
                    self.assertEqual(self.rewrite([bytes([c]) for c in source]),
                                     link(self.uri + expected, params=b"id=42"))

    def test_sandbox_only_maps_existing_mounted_files(self):
        # Do not require a writable /mnt on the test machine.
        with patch.object(module.os.path, "isfile", side_effect=lambda p: p in (b"/mnt/data/a b", b"/tmp/a")):
            self.assertEqual(self.rewrite([link(b"sandbox:/mnt/data/a%20b#L5")]),
                             link(b"vscode://vscode-remote/ssh-remote+yq31/mnt/data/a%20b:5"))
            for target in (b"sandbox:/mnt/missing", b"sandbox:/tmp/a", b"sandbox:/mnt/%2e%2e/tmp/a",
                           b"sandbox://host/mnt/data/a%20b"):
                self.assertEqual(self.rewrite([link(target)]), link(target))

    def test_markdown_locations_and_encoded_paths(self):
        rewriter = module.LinkRewriter("yq31", cwd=self.temp.name)
        name = quote_from_bytes(os.fsencode(self.file.name)).encode()
        for suffix, expected in ((b"#L2C4", b":2:4"), (b"#L2-L5", b":2"), (b":4-9", b":4"),
                                 (b":4:2-8:5", b":4:2"), (":4–8".encode(), b":4")):
            self.assertEqual(rewriter.target(name + suffix), self.uri + expected)
        with patch.dict(os.environ, HOME=self.temp.name):
            self.assertEqual(rewriter.target(b"~/" + name + b"#L12"), self.uri + b":12")

    def test_literal_filename_precedes_markdown_decoding(self):
        for name in (b"a%20b", b"a b", b"a#L10", b"a:10", b"a"):
            (Path(self.temp.name) / os.fsdecode(name)).touch()
        rewriter = module.LinkRewriter("yq31", cwd=self.temp.name)
        for name in (b"a%20b", b"a#L10", b"a:10"):
            # Explicitly relative: a bare a:10 would be a URI with scheme a.
            self.assertTrue(rewriter.target(b"./" + name).endswith(b"/" + quote_from_bytes(name).encode() + b":1"))

    def test_remote_and_application_uris_preserved_even_for_existing_paths(self):
        encoded = quote_from_bytes(self.path, safe="/").encode()
        for prefix in (b"file://other-host", b"file:///", b"vscode://vscode-remote/ssh-remote+elsewhere",
                       b"vscode://settings", b"cursor://agent", b"https://example.com", b"custom:"):
            self.assertEqual(self.rewrite([link(prefix + encoded)]), link(prefix + encoded))

    def test_other_targets_remain_identical(self):
        missing = os.fsencode(self.temp.name) + b"/missing"
        for target in (b"https://example.com/a?q=1", b"file://" + missing + b"#L3", b"relative/a.png",
                       b"//example.com/a", os.fsencode(self.temp.name), missing, b""):
            source = link(target)
            self.assertEqual(self.rewrite([bytes([c]) for c in source]), source)

    def test_other_terminal_strings_are_opaque(self):
        for prefix, end in ((b"\x1b]1337;", b"\x07"), (b"\x1bP", b"\x1b\\"),
                            (b"\x1b_G", b"\x1b\\"), (b"\x1b^", b"\x1b\\")):
            source = prefix + link(self.path, b"\x07") + end
            self.assertEqual(self.rewrite([bytes([c]) for c in source]), source)

    def test_incomplete_and_oversized_sequences_are_preserved(self):
        for source in (b"text\x1b", b"text\x1b]8;id;/tmp/a", b"\x1b]8;;" + b"x" * 70000):
            self.assertEqual(self.rewrite([source]), source)

    def test_ordinary_output_and_terminal_queries_are_not_delayed(self):
        rewriter = module.LinkRewriter("yq31")
        for data in ("正常输出".encode(), b"\x1b[6n", b"\x1b[?1049h", b"\x1b[31mRED\x1b[0m"):
            self.assertEqual(rewriter.feed(data), data)

    def test_pty_exit_code_and_shell_quoting(self):
        argument = "空格 ; $(echo injected) " + chr(39) + chr(34)
        terminal = Terminal(
            [sys.executable, str(WRAPPER), sys.executable, "-c",
             "import os,sys; os.write(1,sys.argv[1].encode()); sys.exit(7)", argument],
            dict(os.environ, VSCODE_SSH_HOST="yq31"),
        )
        self.addCleanup(terminal.close)
        self.assertEqual(terminal.read_until(), argument.encode())
        self.assertEqual(os.waitstatus_to_exitcode(terminal.status), 7)
        self.assertEqual(termios.tcgetattr(terminal.fd), terminal.original)

    def test_termination_restores_terminal(self):
        terminal = Terminal(
            [sys.executable, str(WRAPPER), sys.executable, "-u", "-c",
             "import time; print('READY'); time.sleep(60)"],
            dict(os.environ, VSCODE_SSH_HOST="yq31"),
        )
        self.addCleanup(terminal.close)
        terminal.read_until(b"READY")
        os.kill(terminal.pid, signal.SIGTERM)
        terminal.read_until()
        self.assertEqual(os.waitstatus_to_exitcode(terminal.status), 128 + signal.SIGTERM)
        self.assertEqual(termios.tcgetattr(terminal.fd), terminal.original)

    def test_pty_input_resize_interrupt_exit_and_restoration(self):
        code = r'''
import os, signal, sys, tty
tty.setcbreak(0)
def size(*_):
    s = os.get_terminal_size()
    print(f"SIZE:{s.lines}x{s.columns}", flush=True)
def interrupt(*_):
    print("INTERRUPTED", flush=True)
    sys.exit(23)
signal.signal(signal.SIGWINCH, size)
signal.signal(signal.SIGINT, interrupt)
sys.stdout.buffer.write(bytes.fromhex(sys.argv[1]))
sys.stdout.buffer.flush()
print("TTY:" + str(all(os.isatty(fd) for fd in (0, 1, 2))), flush=True)
size()
while True:
    print("INPUT:" + os.read(0, 3).hex(), flush=True)
'''
        env = dict(os.environ, VSCODE_SSH_HOST="yq31")
        terminal = Terminal([sys.executable, str(WRAPPER), sys.executable, "-u", "-c", code,
                             link(self.path).hex()], env)
        self.addCleanup(terminal.close)
        terminal.read_until(b"SIZE:24x80")
        self.assertIn(b"TTY:True", terminal.output)
        self.assertIn(link(self.uri + b":1"), terminal.output)
        terminal.resize(42, 101)
        terminal.read_until(b"SIZE:42x101")
        os.write(terminal.fd, b"\x1b[A")
        terminal.read_until(b"INPUT:1b5b41")
        os.write(terminal.fd, b"\x03")
        terminal.read_until()
        self.assertIn(b"INTERRUPTED", terminal.output)
        self.assertEqual(os.waitstatus_to_exitcode(terminal.status), 23)
        self.assertEqual(termios.tcgetattr(terminal.fd), terminal.original)


class ShellTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.bin = Path(self.temp.name)
        rc = (ROOT / "zsh/.zshrc").read_text()
        self.functions = rc.split("# ===== Coding Agents with Proxy Support =====", 1)[1].split("# Tokdash", 1)[0]
        for name in ("pi", "claude", "codex", "opencode", "agy", "python3"):
            path = self.bin / name
            path.write_text("#!/bin/sh\nexec /usr/bin/python3 -c 'import json,os,sys; print(json.dumps([os.path.basename(sys.argv[1]), sys.argv[2:], os.getenv(\"TEST_PROXY\")]))' \"$0\" \"$@\"\n")
            path.chmod(0o755)
        self.env = dict(os.environ, PATH=str(self.bin) + ":/usr/bin:/bin", TERM_PROGRAM="vscode",
                        VSCODE_SSH_HOST="yq31", ZSH=str(ROOT / "zsh"))

    def run_shell(self, command, tty=False, **env):
        code = self.functions + '\nsystem_proxy() { export TEST_PROXY=on; }; unset_proxy() { export TEST_PROXY=off; };\n' + command
        args = ["/usr/bin/zsh", "-f", "-c", code]
        environment = dict(self.env, **env)
        if tty:
            terminal = Terminal(args, environment)
            try:
                output = terminal.read_until().decode()
                self.assertEqual(os.waitstatus_to_exitcode(terminal.status), 0)
            finally:
                terminal.close()
        else:
            output = subprocess.check_output(args, env=environment, text=True)
        return json.loads(next(line for line in reversed(output.splitlines()) if line.startswith("[")))

    def test_interactive_launch_and_argument_preservation(self):
        # Exercise argument forwarding independently of the user's default agent.
        self.env["AGY_DEFAULT_AGENT"] = ""
        for command in ("pi", "claude", "codex", "opencode", "agy"):
            result = self.run_shell(command + " 'a b' 'quote\"value'", tty=True)
            self.assertEqual(result[:2], ["python3", [str(WRAPPER), command, "a b", 'quote"value']])

    def test_agy_default_agent_and_overrides(self):
        home = self.bin / "home"
        agents = home / ".gemini/config/agents"
        agents.mkdir(parents=True)
        (agents / "main.md").touch()
        self.env["HOME"] = str(home)
        self.env.pop("AGY_DEFAULT_AGENT", None)
        for command, env, expected in (
            ("agy 'a b'", {}, ["--agent", "main", "a b"]),
            ("agy --agent other 'a b'", {}, ["--agent", "other", "a b"]),
            ("agy 'a b'", {"AGY_DEFAULT_AGENT": ""}, ["a b"]),
            ("agy --agent '' 'a b'", {}, ["--agent", "", "a b"]),
        ):
            with self.subTest(command=command, env=env):
                result = self.run_shell(command, tty=True, **env)
                self.assertEqual(result[:2], ["python3", [str(WRAPPER), "agy", *expected]])

    def test_bypass_without_tty_vscode_or_host(self):
        self.assertEqual(self.run_shell("pi 'a b'")[:2], ["pi", ["a b"]])
        for env in ({"TERM_PROGRAM": "other"}, {"VSCODE_SSH_HOST": ""}):
            self.assertEqual(self.run_shell("pi", tty=True, **env)[0], "pi")
        for command in ("pi | cat", "pi 2>/dev/null"):
            self.assertEqual(self.run_shell(command, tty=True)[0], "pi")

    def test_noninteractive_modes_bypass(self):
        for command in ("pi --mode rpc", "pi --mode=json", "pi -p test", "claude --print test",
                        "claude --output-format=json", "codex exec test", "codex review", "opencode run test",
                        "agy acp", "agy -p test", "agy --print=test", "agy --prompt=test"):
            self.assertEqual(self.run_shell(command, tty=True)[0], command.split()[0])
        # Codex -p means profile, not print mode.
        self.assertEqual(self.run_shell("codex -p work", tty=True)[0], "python3")

    def test_proxy_branches_and_no_proxy_flag_removal(self):
        for command, proxy, args in (("codex --no-proxy exec test", "off", ["exec", "test"]),
                                     ("opencode --no_proxy run test", "off", ["run", "test"]),
                                     ("codex --help", None, ["--help"]),
                                     ("opencode models", None, ["models"]),
                                     ("codex exec test", "on", ["exec", "test"])):
            result = self.run_shell(command)
            self.assertEqual(result[1:], [args, proxy])
        result = self.run_shell("codex --no-proxy 'a b'", tty=True)
        self.assertEqual(result[0], "python3")
        self.assertEqual(result[1], [str(WRAPPER), "codex", "a b"])
        self.assertEqual(result[2], "off")

    def test_agy_restores_conversation_model_on_resume(self):
        fake_home = Path(self.temp.name) / "home"
        work_dir = fake_home / "work.dir+1"
        work_dir.mkdir(parents=True)
        cache_dir = fake_home / ".gemini" / "antigravity-cli" / "cache"
        cache_dir.mkdir(parents=True)
        (cache_dir / "last_conversations.json").write_text(
            json.dumps({str(work_dir): "conv-carbon"}), encoding="utf-8"
        )
        for conv_id, models in (
            ("conv-carbon", ["gemini-4-neon-high", "gemini-4-carbon-medium"]),
            ("conv-neon", ["gemini-4-neon-xhigh"]),
        ):
            log_dir = fake_home / ".gemini" / "antigravity-cli" / "brain" / conv_id / ".system_generated" / "logs"
            log_dir.mkdir(parents=True)
            lines = [
                json.dumps({"step_index": i, "type": "PLANNER_RESPONSE", "status": "DONE",
                            "created_at": "2026-11-25T12:00:00Z", "model": m,
                            "tool_calls": [{"args": '{"model":"nested-ignored"}'}]},
                           separators=(",", ":"))
                for i, m in enumerate(models)
            ]
            (log_dir / "transcript.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

        env = {"HOME": str(fake_home)}
        # -c resolves cwd -> conv-carbon -> last model gemini-4-carbon-medium
        res = self.run_shell(f"cd {work_dir!s} && agy -c", **env)
        self.assertEqual(res, ["agy", ["--model", "gemini-4-carbon-medium", "-c"], "on"])

        # -r / --resume= / --conversation
        self.assertEqual(
            self.run_shell("agy -r conv-neon", **env),
            ["agy", ["--model", "gemini-4-neon-xhigh", "-r", "conv-neon"], "on"],
        )
        self.assertEqual(
            self.run_shell("agy --resume=conv-carbon", **env),
            ["agy", ["--model", "gemini-4-carbon-medium", "--resume=conv-carbon"], "on"],
        )
        self.assertEqual(
            self.run_shell("agy --no-proxy --conversation conv-neon", **env),
            ["agy", ["--model", "gemini-4-neon-xhigh", "--conversation", "conv-neon"], "off"],
        )

        # Explicit --model or --settings with model must NOT be overridden
        self.assertEqual(
            self.run_shell(f"cd {work_dir!s} && agy -c --model gemini-4-neon-high", **env),
            ["agy", ["-c", "--model", "gemini-4-neon-high"], "on"],
        )
        self.assertEqual(
            self.run_shell(f"cd {work_dir!s} && agy -c --settings '{{\"model\":\"Gemini 4 Neon (High)\"}}'", **env),
            ["agy", ["-c", "--settings", '{"model":"Gemini 4 Neon (High)"}'], "on"],
        )
        # --settings without model still restores
        self.assertEqual(
            self.run_shell(f"cd {work_dir!s} && agy -c --settings '{{\"colorScheme\":\"dark\"}}'", **env),
            ["agy", ["--model", "gemini-4-carbon-medium", "-c", "--settings", '{"colorScheme":"dark"}'], "on"],
        )

        # -p "-c" value must not trigger continue; missing transcript / --help must not inject
        self.assertEqual(self.run_shell(f"cd {work_dir!s} && agy -p -c", **env), ["agy", ["-p", "-c"], "on"])
        self.assertEqual(self.run_shell("agy -r missing-id", **env), ["agy", ["-r", "missing-id"], "on"])
        self.assertEqual(self.run_shell(f"cd {work_dir!s} && agy -c --help", **env), ["agy", ["-c", "--help"], "on"])


if __name__ == "__main__":
    unittest.main()
