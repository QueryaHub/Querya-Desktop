#!/usr/bin/env python3
"""Check a daily-review issue body against docs/daily-review-issue-template.md.

usage: check_daily_review_issue.py [--title TITLE] [BODY.md]

Reads the body from BODY.md, or from stdin when BODY.md is omitted. Prints one
line per broken rule and exits 1 when any rule is broken, 0 when the body holds
the contract. The rules (#2879): the title is the key, or the key stands in the
first lines of the body; the first line of the body is `<repo>: <path>:<line>`;
the body holds a bullet with the essence of the finding; an `Evidence:` line
names the report committed with the run, or says `не найден`.
"""
import re
import sys

# `<repo>: <path>:<line>` and the bare `<path>:<line>` a worker anchors on.
ANCHOR = re.compile(r"^(?:[^:]+: )?[^\s:]+:\d+$")
BULLET = re.compile(r"^\s*[-*] \S")
EVIDENCE = re.compile(r"^Evidence:\s*\S")
KEY_LINE = "Ключ: "


def check(title, body):
    """Return one message per broken rule of the template, empty when it holds."""
    lines = body.splitlines()
    filled = [line for line in lines if line.strip()]
    broken = []

    key = next((line[len(KEY_LINE):].strip() for line in lines
                if line.startswith(KEY_LINE)), None)
    if title is not None and key is not None:
        head = filled[:3]
        if title.strip() != key and not any(key in line for line in head):
            broken.append(
                f"rule 1: title {title.strip()!r} is not the key {key!r}, and the "
                "key is not in the first lines of the body")

    if not filled:
        broken.append("rule 2: the body is empty")
    elif not ANCHOR.match(filled[0].strip()):
        broken.append(
            f"rule 2: the first line {filled[0].strip()!r} is not `<repo>: <path>:<line>`")

    if not any(BULLET.match(line) for line in lines):
        broken.append("rule 3: the body holds no bullet with the essence of the finding")

    if not any(EVIDENCE.match(line) for line in lines):
        broken.append("rule 4: no `Evidence:` line naming the report or `не найден`")

    return broken


def main(argv):
    title = None
    path = None
    args = list(argv[1:])
    while args:
        arg = args.pop(0)
        if arg == "--title":
            title = args.pop(0)
        elif arg in ("-h", "--help"):
            print(__doc__)
            return 0
        else:
            path = arg

    if path:
        with open(path, encoding="utf-8") as handle:
            body = handle.read()
    else:
        body = sys.stdin.read()
    broken = check(title, body)
    for message in broken:
        print(message)
    return 1 if broken else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))