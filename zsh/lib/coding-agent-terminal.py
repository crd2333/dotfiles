#!/usr/bin/env python3
"""Make local OSC 8 file links clickable in a VSCode Remote-SSH terminal."""

import os
import re
import shlex
import signal
import subprocess
import sys
from urllib.parse import quote, quote_from_bytes, unquote_to_bytes

OSC8 = b"\x1b]8;"
OSC_END = re.compile(rb"\x07|\x1b\\")
ST = re.compile(rb"\x1b\\")
SCHEME = re.compile(rb"^[a-zA-Z][a-zA-Z0-9+.-]*:")
# Only local, absolute file targets. Never reinterpret remote or app-specific URLs.
LOCAL_URI = re.compile(
    rb"^(?:file:(?://(?:localhost)?)?|(?:vscode|vscode-insiders|cursor|windsurf)://file"
    rb"|sandbox:(?=/mnt/))(?=/(?!/))", re.I)
# Codex accepts both :line:column and #LlineCcolumn. Open ranges at their start.
LOCATION = re.compile(rb"(:\d+(?::\d+)?)(?:(?:-|\xe2\x80\x93)\d+(?::\d+)?)?\Z")
FILE_LINE = re.compile(rb"L([1-9]\d*)(?:C([1-9]\d*))?(?:-L[1-9]\d*(?:C[1-9]\d*)?)?")


class LinkRewriter:
    def __init__(self, host, cwd=None):
        self.base = ("vscode://vscode-remote/ssh-remote+" + quote(host, safe="")).encode()
        self.cwd = os.fsencode(cwd) if cwd is not None else os.getcwdb()
        self.pending = b""
        self.string_end = None

    def editor_uri(self, path, suffix):
        return self.base + quote_from_bytes(path, safe="/").encode() + suffix

    def resolve(self, path, fragment=b""):
        if not path or path.startswith(b"//") or SCHEME.match(path):
            return None
        if path.startswith(b"~/"):
            path = os.path.expanduser(path)
        path = os.path.abspath(os.path.join(self.cwd, path))
        if os.path.isfile(path):
            line = FILE_LINE.fullmatch(fragment)
            suffix = b":1"
            if line:
                suffix = b":" + line[1] + (b":" + line[2] if line[2] else b"")
            return self.editor_uri(path, suffix)
        # A literal filename (including colons) wins over a source location.
        location = LOCATION.search(path)
        if location and os.path.isfile(path[:location.start()]):
            return self.editor_uri(path[:location.start()], location[1])
        return None

    def target(self, target):
        uri = LOCAL_URI.match(target)
        if uri:
            path, _, fragment = target[uri.end():].partition(b"#")
            path = unquote_to_bytes(path.partition(b"?")[0])
            if uri.group().lower() == b"sandbox:" and not os.path.normpath(path).startswith(b"/mnt/"):
                return target
            return self.resolve(path, fragment) or target
        if target.startswith(b"//") or SCHEME.match(target):
            return target
        # Bare Markdown paths can contain literal '#', '?' and percent escapes.
        literal = self.resolve(target)
        if literal:
            return literal
        path, sep, fragment = target.partition(b"#")
        if sep:
            original = self.resolve(path, fragment)
            if original:
                return original
        if b"%" in path or b"?" in path:
            decoded = unquote_to_bytes(path.partition(b"?")[0])
            return self.resolve(decoded, fragment) or target
        return target

    def feed(self, data):
        self.pending += data
        output = bytearray()
        while self.pending:
            # Pass other OSC/DCS/APC strings through without buffering their payloads.
            if self.string_end is not None:
                end = self.string_end.search(self.pending)
                if end:
                    output.extend(self.pending[:end.end()])
                    self.pending = self.pending[end.end():]
                    self.string_end = None
                    continue
                keep = 1 if self.pending.endswith(b"\x1b") else 0
                size = len(self.pending) - keep
                output.extend(self.pending[:size])
                self.pending = self.pending[size:]
                break

            start = self.pending.find(b"\x1b")
            if start < 0:
                output.extend(self.pending)
                self.pending = b""
                break
            output.extend(self.pending[:start])
            self.pending = self.pending[start:]
            if len(self.pending) < 2:
                break
            if self.pending[1] not in b"]P_^X":
                output.append(self.pending[0])
                self.pending = self.pending[1:]
                continue
            if self.pending.startswith(b"\x1b]"):
                if len(self.pending) < len(OSC8) and OSC8.startswith(self.pending):
                    break
                if self.pending.startswith(OSC8):
                    end = OSC_END.search(self.pending, len(OSC8))
                    if end:
                        params, separator, target = self.pending[len(OSC8):end.start()].partition(b";")
                        output.extend(OSC8 + params + separator)
                        output.extend(self.target(target) if separator else target)
                        output.extend(self.pending[end.start():end.end()])
                        self.pending = self.pending[end.end():]
                        continue
                    if len(self.pending) <= 65536:
                        break
                self.string_end = OSC_END
            else:
                self.string_end = ST
            output.extend(self.pending[:2])
            self.pending = self.pending[2:]
        return bytes(output)

    def finish(self):
        pending, self.pending = self.pending, b""
        return pending


def main():
    rewriter = LinkRewriter(os.environ["VSCODE_SSH_HOST"])
    # script handles raw input, signals, window resizing and terminal restoration.
    command = "exec " + shlex.join(sys.argv[1:])
    with subprocess.Popen(
        ["script", "-qefc", command, "/dev/null"], stdout=subprocess.PIPE
    ) as child:
        termination_signal = 0

        def forward_signal(number, _):
            nonlocal termination_signal
            termination_signal = number
            child.send_signal(number)

        for sig in (signal.SIGHUP, signal.SIGTERM):
            signal.signal(sig, forward_signal)
        try:
            while data := os.read(child.stdout.fileno(), 65536):
                sys.stdout.buffer.write(rewriter.feed(data))
                sys.stdout.buffer.flush()
            sys.stdout.buffer.write(rewriter.finish())
            sys.stdout.buffer.flush()
            status = child.wait()
            return 128 + termination_signal if termination_signal else status
        finally:
            if child.poll() is None:
                child.terminate()


if __name__ == "__main__":
    sys.exit(main())
