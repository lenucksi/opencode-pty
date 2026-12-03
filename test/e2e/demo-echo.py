import sys

# A tiny interactive program for the TUI panel's send dialog. Canned output only:
# it echoes what a human typed through the plugin, so the recording can show the
# "send" gesture having an effect in the PTY.

sys.stdout.write("\x1b[1;36mconsole\x1b[0m \x1b[2m— demo echo session\x1b[0m\r\n")
sys.stdout.write("\x1b[2mEvery line you send is delivered as if typed.\x1b[0m\r\n")
sys.stdout.write("\x1b[2m────────────────────────────────────────────────\x1b[0m\r\n")
sys.stdout.flush()

for line in sys.stdin:
    text = line.rstrip("\r\n")
    if text:
        sys.stdout.write(f"\x1b[32m←\x1b[0m {text}\r\n")
        sys.stdout.flush()
