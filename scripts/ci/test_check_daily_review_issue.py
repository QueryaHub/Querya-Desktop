#!/usr/bin/env python3
"""Tests for check_daily_review_issue.py. Run: python3 scripts/ci/test_check_daily_review_issue.py"""
import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout

sys.path.insert(0, os.path.dirname(__file__))
import check_daily_review_issue as cdri  # noqa: E402

KEY = "Qorch/QorchSearchService/index-pk-not-scoped-by-doc-type"
FOOTER = f"""
Evidence: audit/Qorch/QorchSearchService/report-2026-12-26.md
Ключ: {KEY}
"""

# The body of QorchSearchService#29 — the shape the nightly run writes. THIN is
# the same body without the bullet: the thin body #2879 reported.
GOOD = """actions.go:145

- `actions.go:231` (кривой штамп) и `:242` (отсутствующий штамп) оба ставят
  `UpdatedAtMillis = 0` → атрибут исчезает.

Severity: low · Приоритет: low
Репозиторий: Qorch/QorchSearchService
Источник: Безопасник, ежедневный обзор 2026-12-26 (run 11, диф-ревью)
""" + FOOTER

THIN = """actions.go:145

audit/Qorch/QorchSearchService/report-2026-12-26.md
""" + FOOTER


def rules(messages):
    return [message.split(":")[0] for message in messages]


class CheckDailyReviewIssueTest(unittest.TestCase):
    def test_contract_body_passes(self):
        self.assertEqual(cdri.check(KEY, GOOD), [])

    def test_key_in_the_first_lines_passes_without_a_title(self):
        self.assertEqual(cdri.check(None, GOOD), [])

    def test_key_in_the_first_lines_saves_an_off_title(self):
        body = GOOD.replace("actions.go:145\n",
                             f"actions.go:145\n{KEY}\n", 1)
        self.assertEqual(cdri.check("без ошибки и без лога", body), [])

    def test_title_off_the_key_fails_rule_1(self):
        self.assertEqual(rules(cdri.check("без ошибки и без лога", GOOD)), ["rule 1"])

    def test_missing_key_fails_rule_1(self):
        body = "actions.go:145\n\n- суть\n\nEvidence: audit/x/report.md\n"
        self.assertEqual(rules(cdri.check("ключ", body)), ["rule 1"])

    def test_body_without_an_anchor_fails_rule_2(self):
        body = "Пропущен индекс.\n\n- суть\n" + FOOTER
        self.assertEqual(rules(cdri.check(None, body)), ["rule 2"])

    def test_thin_body_fails_rule_3(self):
        self.assertEqual(rules(cdri.check(None, THIN)), ["rule 3"])

    def test_missing_evidence_fails_rule_4(self):
        body = GOOD.replace(
            "Evidence: audit/Qorch/QorchSearchService/report-2026-12-26.md\n", "")
        self.assertEqual(rules(cdri.check(None, body)), ["rule 4"])

    def test_evidence_must_name_a_report(self):
        body = GOOD.replace("Evidence: audit/Qorch/QorchSearchService/report-2026-12-26.md",
                            "Evidence: TODO")
        self.assertEqual(rules(cdri.check(None, body)), ["rule 4"])

    def test_evidence_not_found_passes(self):
        body = GOOD.replace(
            "Evidence: audit/Qorch/QorchSearchService/report-2026-12-26.md",
            "Evidence: не найден")
        self.assertEqual(cdri.check(None, body), [])

    def test_cli_reports_and_exits_non_zero(self):
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False,
                                         encoding="utf-8") as handle:
            handle.write(GOOD)
            path = handle.name
        out = io.StringIO()
        with redirect_stdout(out):
            code = cdri.main(["prog", "--title", "без ошибки и без лога", path])
        os.unlink(path)
        self.assertEqual(code, 1)
        self.assertIn("rule 1", out.getvalue())


if __name__ == "__main__":
    unittest.main()