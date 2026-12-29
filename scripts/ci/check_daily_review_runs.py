#!/usr/bin/env python3
"""Run the daily-review contract checker over the live bodies of the newest run.

usage: check_daily_review_runs.py

Source (#2889): the GitHub issues the nightly audit run files — their bodies
carry the footer `Источник: Безопасник, ежедневный обзор <date> (run N, ...)`.
The script takes the newest run date, checks every issue of that run with
check_daily_review_issue.check(), and prints the broken rules per issue
(`<repo>#<number>: rule N: ...`). Exits 1 when any body breaks the contract
(a thin issue colors the run) or when no issue is visible at all — the gate
is never empty. Needs `gh` with read access to the Qorch repos; in CI the
step passes secrets.QUERYA_DISPATCH_TOKEN as GH_TOKEN.
"""
import json
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_daily_review_issue as cdri  # noqa: E402

# The run footer the Безопасник sync writes into every issue body.
FOOTER = re.compile(r"ежедневный обзор (\d{4}-\d{2}-\d{2})(?: \(run (\d+),)?")
# shortcut: org:Qorch + one page of 100 — a nightly wave files ~30 issues
# (485 in total, newest run 31); paginate if a run ever exceeds the page.
QUERY = '"ежедневный обзор" in:body org:Qorch'


def search():
    """The 100 newest issues whose body holds the run footer."""
    url = ("search/issues?q=" + urllib.parse.quote(QUERY)
           + "&sort=created&order=desc&per_page=100")
    done = subprocess.run(["gh", "api", url], capture_output=True, text=True)
    if done.returncode != 0:
        raise SystemExit(f"gh api search failed: {done.stderr.strip()}")
    return json.loads(done.stdout)["items"]


def run_of(item):
    """The (date, run number) the issue footer names, or None."""
    match = FOOTER.search(item.get("body") or "")
    return (match.group(1), match.group(2)) if match else None


def repo_of(item):
    """`Qorch/<Repo>` from the search item's repository_url."""
    return "/".join(item["repository_url"].rstrip("/").split("/")[-2:])


def newest_run(items):
    """The items of the newest run, or [] when no footer is visible."""
    runs = [run_of(item) for item in items]
    runs = [run for run in runs if run]
    if not runs:
        return []
    newest = max(runs, key=lambda run: run[0])
    return [item for item in items if run_of(item) == newest]


def check_items(items):
    """One `(label, message)` pair per broken rule of every item."""
    broken = []
    for item in items:
        for message in cdri.check(item.get("title"), item.get("body") or ""):
            broken.append((f"{repo_of(item)}#{item['number']}", message))
    return broken


def main():
    items = search()
    run_items = newest_run(items)
    if not run_items:
        print("no daily-review issue visible: the search found no body with "
              "the run footer — check the gh token scope (Qorch repos) or the run")
        return 1
    date, run = run_of(run_items[0])
    broken = check_items(run_items)
    for label, message in broken:
        print(f"{label}: {message}")
    print(f"checked {len(run_items)} issues of the daily review "
          f"{date}" + (f" (run {run})" if run else "")
          + f": {len(broken)} broken rules")
    return 1 if broken else 0


if __name__ == "__main__":
    sys.exit(main())