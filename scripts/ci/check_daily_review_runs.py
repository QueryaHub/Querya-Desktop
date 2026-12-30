#!/usr/bin/env python3
"""Run the daily-review contract checker over the live bodies of the newest run.

usage: check_daily_review_runs.py

Source (#2889): the GitHub issues the nightly audit run files — their bodies
carry the footer `Источник: Безопасник, ежедневный обзор <date> (run N, ...)`.
The script takes the newest run date, checks every issue of that run with
check_daily_review_issue.check(), and prints the broken rules per issue
(`<repo>#<number>: rule N: ...`). Exits 1 when any body breaks the contract
(a thin issue colors the run) or when no issue is visible at all — the gate
is never empty. Needs `GH_TOKEN` (or `GITHUB_TOKEN`) with read access to the
Qorch repos; in CI the step passes secrets.QUERYA_DISPATCH_TOKEN. No `gh`
binary: the self-hosted runners do not install it (docs/ci-runners.md).
"""
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_daily_review_issue as cdri  # noqa: E402

# The run footer the Безопасник sync writes into every issue body. Anchored on
# the footer's own words so prose that merely quotes «ежедневный обзор» cannot
# set the run date.
FOOTER = re.compile(
    r"Источник: Безопасник, ежедневный обзор (\d{4}-\d{2}-\d{2})(?: \(run (\d+),)?")
# shortcut: org:Qorch — the run files only into Qorch repos; a wave grows past
# one page (485 in total), so search() paginates instead of truncating.
# `is:issue` is required by the search API (gh used to add it implicitly).
QUERY = 'is:issue "ежедневный обзор" in:body org:Qorch'
PAGES = 10


def fetch(page):
    """One page (100) of the newest issues whose body holds the run footer."""
    url = ("https://api.github.com/search/issues?q=" + urllib.parse.quote(QUERY)
           + f"&sort=created&order=desc&per_page=100&page={page}")
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    headers = {"Accept": "application/vnd.github+json",
               "User-Agent": "querya-daily-review-gate"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(request) as response:
            return json.loads(response.read())["items"]
    except urllib.error.HTTPError as error:
        detail = error.read()[:200].decode("utf-8", "replace")
        raise SystemExit(f"github api search failed: HTTP {error.code} {detail}")


def search():
    """Every issue of the search, paginated until a short page ends it."""
    items = []
    for page in range(1, PAGES + 1):
        batch = fetch(page)
        items.extend(batch)
        if len(batch) < 100:
            break
    return items


def run_of(item):
    """The (date, run number) the issue footer names, or None."""
    match = FOOTER.search(item.get("body") or "")
    return (match.group(1), match.group(2)) if match else None


def repo_of(item):
    """`Qorch/<Repo>` from the search item's repository_url."""
    return "/".join(item["repository_url"].rstrip("/").split("/")[-2:])


def newest_run(items):
    """The items of the newest run, or [] when no footer is visible."""
    dates = [run[0] for item in items if (run := run_of(item))]
    if not dates:
        return []
    # Keyed on the date alone: the same wave may carry footer variants
    # (run number present or not), and all of them belong to the check.
    newest = max(dates)
    return [item for item in items
            if (run := run_of(item)) and run[0] == newest]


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
              "the run footer — check the GH_TOKEN scope (Qorch repos) or the run")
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