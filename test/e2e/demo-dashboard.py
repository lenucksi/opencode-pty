import shutil
import sys
import time

# Deterministic, canned full-screen dashboard. Synthetic only. It uses the
# alternate screen and redraws in place, which is what makes it a full-screen
# PTY program rather than a log: the recording shows the emulator switching
# buffers, and the layout adapts to the session's size.

STEPS = [
    ("resolve", "412 packages", 0.8, "done"),
    ("compile", "chunk {chunk}/19", 0.0, "running"),
    ("test", "0 / 148", 0.0, "waiting"),
    ("publish", "waiting", 0.0, "waiting"),
]

LOG = [
    "resolved 412 packages in 0.8s",
    "compile  chunk 01/19",
    "compile  chunk 02/19",
    "compile  chunk 03/19",
    "compile  chunk 04/19",
    "compile  chunk 05/19",
    "compile  chunk 06/19",
    "compile  chunk 07/19",
    "compile  chunk 08/19",
    "compile  chunk 09/19",
    "compile  chunk 10/19",
    "compile  chunk 11/19",
    "compile  chunk 12/19",
    "compile  chunk 13/19",
    "compile  chunk 14/19",
    "compile  chunk 15/19",
    "compile  chunk 16/19",
    "compile  chunk 17/19",
    "compile  chunk 18/19",
    "compile  chunk 19/19",
    "compile  done in 6.4s",
    "test     starting 148 specs",
    "test     ✓ 24 passed",
    "test     ✓ 48 passed",
]


def bar(percent: int, width: int) -> str:
    filled = round(width * percent / 100)
    return "█" * filled + "░" * (width - filled)


def paint(row: str) -> str:
    text = row.strip()
    if text.startswith("agentterm demo"):
        return f"\x1b[1;35m{row}\x1b[0m"
    if text.startswith("✓"):
        return f"\x1b[32m{row}\x1b[0m"
    if text.startswith("▶"):
        return f"\x1b[36m{row}\x1b[0m"
    if text.startswith("●"):
        return f"\x1b[32m{row}\x1b[0m"
    return row


def draw(frame: int, width: int, height: int) -> str:
    percent = min(99, frame * 4)
    chunk = min(19, 1 + frame // 2)
    log_lines = LOG[max(0, frame - (height - 22)) : frame + 1]

    inner = width - 4
    rows = [
        f" agentterm demo · deploy dashboard  ·  staging  ·  release v2.4.0",
        "",
        f"  build #1842    workers running    region eu-central",
        "",
        "  steps",
    ]
    for name, detail, _seconds, state in STEPS:
        mark = {"done": " ✓", "running": " ▶", "waiting": " ·"}[state]
        if name == "compile" and state == "running":
            detail = f"[{bar(percent, 26)}] {percent:3d}%"
        rows.append(f"  {mark} {name:<9} {detail}")

    rows += [
        "",
        "  workers",
        "  ● worker-1  running  job 1842-compile  12.4s",
        "  ● worker-2  running  job 1842-lint      3.1s",
        "  ○ worker-3  idle",
        "",
        "  log",
    ]
    rows += [f"  {line}" for line in log_lines]

    while len(rows) < height - 3:
        rows.append("")

    out = ["╭" + "─" * (width - 2) + "╮"]
    for row in rows[: height - 3]:
        out.append("│" + paint(row.ljust(inner)[:inner]) + " │")
    out.append("╰" + "─" * (width - 2) + "╯")
    out.append("  canvas · full-screen PTY · alternate screen")
    return "\x1b[H" + "\n".join(out)


def main() -> None:
    size = shutil.get_terminal_size((100, 30))
    width = max(60, min(size.columns, 110))
    height = max(20, min(size.lines, 36))

    sys.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J")
    sys.stdout.flush()
    try:
        for frame in range(3600):
            sys.stdout.write(draw(frame, width, height))
            sys.stdout.flush()
            time.sleep(0.4)
    finally:
        sys.stdout.write("\x1b[?25h\x1b[?1049l")
        sys.stdout.flush()


main()
