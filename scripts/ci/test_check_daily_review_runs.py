#!/usr/bin/env python3
"""Tests for check_daily_review_runs.py. Run: python3 scripts/ci/test_check_daily_review_runs.py"""
import io
import sys
import unittest
import urllib.error
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_daily_review_runs as cdrr  # noqa: E402

GOOD_BODY = """actions.go:145

- кривой штамп: `UpdatedAtMillis = 0` → атрибут исчезает.

Severity: low · Приоритет: low
Репозиторий: Qorch/QorchSearchService
Источник: Безопасник, ежедневный обзор 2026-12-29 (run 14, диф-ревью)
Evidence: audit/Qorch/QorchSearchService/report-2026-12-29.md
Ключ: Qorch/QorchSearchService/index-pk-not-scoped-by-doc-type
"""

def item(repo, number, title, body, created="2026-12-29T08:10:00Z"):
    return {
        "repository_url": f"https://api.github.com/repos/Qorch/{repo}",
        "number": number,
        "title": title,
        "body": body,
        "created_at": created,
    }


class RunOfTest(unittest.TestCase):
    def test_footer_yields_date_and_run(self):
        found = cdrr.run_of(item("R", 1, "t", GOOD_BODY))
        self.assertEqual(found, ("2026-12-29", "14"))

    def test_body_without_footer_is_none(self):
        self.assertIsNone(cdrr.run_of(item("R", 1, "t", "нет футера")))

    def test_quoted_prose_without_the_footer_words_is_none(self):
        body = ("проза цитирует «ежедневный обзор 2026-01-01», но это не футер\n"
                "и без префикса `Источник: Безопасник`\n")
        self.assertIsNone(cdrr.run_of(item("R", 1, "t", body)))

    def test_footer_without_a_run_number_still_yields_the_date(self):
        body = GOOD_BODY.replace(" (run 14, диф-ревью)", "")
        self.assertEqual(cdrr.run_of(item("R", 1, "t", body)),
                         ("2026-12-29", None))


class RepoOfTest(unittest.TestCase):
    def test_repo_of_reads_the_repository_url(self):
        self.assertEqual(cdrr.repo_of(item("QorchBackend", 7, "t", "")),
                         "Qorch/QorchBackend")


class NewestRunTest(unittest.TestCase):
    def test_only_the_newest_run_is_checked(self):
        old = item("QorchOld", 1, "старый", GOOD_BODY.replace("2026-12-29", "2026-12-28"),
                   created="2026-12-28T08:10:00Z")
        new = item("QorchNew", 2, "новый", GOOD_BODY)
        items = cdrr.newest_run([old, new])
        self.assertEqual([entry["number"] for entry in items], [2])

    def test_no_footer_means_an_empty_gate(self):
        self.assertEqual(cdrr.newest_run([item("R", 1, "t", "нет футера")]), [])

    def test_footer_variants_of_one_date_stay_in_the_wave(self):
        with_run = item("QorchA", 1, "a", GOOD_BODY)
        without_run = item("QorchB", 2, "b",
                           GOOD_BODY.replace(" (run 14, диф-ревью)", ""))
        items = cdrr.newest_run([with_run, without_run])
        self.assertEqual(sorted(entry["number"] for entry in items), [1, 2])


class CheckItemsTest(unittest.TestCase):
    def test_broken_rules_name_the_issue(self):
        thin = item("QorchSearchService", 66, "без ошибки и без лога",
                    "actions.go:145\n\nreport.md\n")
        broken = cdrr.check_items([thin])
        self.assertTrue(broken)
        for label, message in broken:
            self.assertEqual(label, "Qorch/QorchSearchService#66")
            self.assertIn("rule", message)

    def test_contract_body_yields_nothing(self):
        key = "Qorch/QorchSearchService/index-pk-not-scoped-by-doc-type"
        good = item("QorchSearchService", 29, key, GOOD_BODY)
        self.assertEqual(cdrr.check_items([good]), [])


class FallbackTest(unittest.TestCase):
    """The fine-grained CI token 422s the org: search (run 52656782078)."""

    def setUp(self):
        self._fetch, self._fetch_repo = cdrr.fetch, cdrr.fetch_repo

    def tearDown(self):
        cdrr.fetch, cdrr.fetch_repo = self._fetch, self._fetch_repo

    @staticmethod
    def http_error(code, body):
        return urllib.error.HTTPError(
            "https://api.github.com/search/issues", code, "err", {},
            io.BytesIO(body.encode("utf-8")))

    BLIND = ('{"message":"The listed users and repositories cannot be '
             'searched either because the resources do not exist or you do '
             'not have permission to view them."}')

    def test_org_search_422_falls_back_to_the_per_repo_walk(self):
        wave = item("QorchSearchService", 31, "t", GOOD_BODY)
        cdrr.fetch = lambda page: (_ for _ in ()).throw(
            self.http_error(422, self.BLIND))
        cdrr.fetch_repo = (lambda repo, since: [wave]
                           if repo == "QorchSearchService" else [])
        items = cdrr.search()
        self.assertEqual([entry["number"] for entry in items], [31])

    def test_other_422_stays_a_failure(self):
        cdrr.fetch = lambda page: (_ for _ in ()).throw(
            self.http_error(422, '{"message":"Query must include is:issue"}'))
        with self.assertRaises(SystemExit) as caught:
            cdrr.search()
        self.assertIn("is:issue", str(caught.exception))

    def test_expired_token_fails_with_a_re_seat_hint(self):
        cdrr.fetch = lambda page: (_ for _ in ()).throw(
            self.http_error(401, '{"message":"Bad credentials"}'))
        with self.assertRaises(SystemExit) as caught:
            cdrr.search()
        self.assertIn("re-seat QORCH_READ_TOKEN", str(caught.exception))

    def test_every_repo_blind_fails_with_a_token_hint(self):
        cdrr.fetch = lambda page: (_ for _ in ()).throw(
            self.http_error(422, self.BLIND))
        cdrr.fetch_repo = lambda repo, since: (_ for _ in ()).throw(
            self.http_error(404, "{}"))
        with self.assertRaises(SystemExit) as caught:
            cdrr.search()
        self.assertIn("cannot see any Qorch repo", str(caught.exception))


class SearchPagingTest(unittest.TestCase):
    def test_search_paginates_until_a_short_page(self):
        full = [item("R", n, "t", GOOD_BODY,
                     created=f"2026-12-{29 - n // 100:02d}T08:00:00Z")
                for n in range(100)]
        tail = [item("R", 200, "t", GOOD_BODY)]
        pages = iter([full, tail])
        cdrr.fetch = lambda page: next(pages)
        self.assertEqual(len(cdrr.search()), 101)


class MainTest(unittest.TestCase):
    def setUp(self):
        self._search = cdrr.search

    def tearDown(self):
        cdrr.search = self._search

    def test_main_warns_on_a_thin_body_and_names_the_issue_but_exits_zero(self):
        thin = item("QorchSyncService", 66, "есть в соседней функции",
                    "sync.go:9\n\nreport-2026-12-29.md\n"
                    "Источник: Безопасник, ежедневный обзор 2026-12-29 (run 14, диф-ревью)\n")
        cdrr.search = lambda: [thin]
        out = io.StringIO()
        with redirect_stdout(out):
            code = cdrr.main()
        self.assertEqual(code, 0)  # warn-only gate (item 665)
        printed = out.getvalue()
        self.assertIn("Qorch/QorchSyncService#66", printed)
        self.assertIn("rule 1", printed)
        self.assertIn("rule 3", printed)
        self.assertIn("checked 1 issues", printed)
        self.assertIn("3 broken rules", printed)

    def test_main_fails_when_nothing_is_visible(self):
        cdrr.search = lambda: []
        out = io.StringIO()
        with redirect_stdout(out):
            code = cdrr.main()
        self.assertEqual(code, 1)
        self.assertIn("no daily-review issue visible", out.getvalue())

    def test_main_passes_on_a_green_run(self):
        good = item("QorchSearchService", 29,
                    "Qorch/QorchSearchService/index-pk-not-scoped-by-doc-type",
                    GOOD_BODY)
        cdrr.search = lambda: [good]
        out = io.StringIO()
        with redirect_stdout(out):
            code = cdrr.main()
        self.assertEqual(code, 0)
        self.assertIn("0 broken rules", out.getvalue())


if __name__ == "__main__":
    unittest.main()