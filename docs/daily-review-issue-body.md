# Копия секции `## Issue body` (security-audit skill)

Дамп секции `## Issue body` из `diff-review/instructions.md` security-audit
skill'а (`~/.claude/skills/security-audit/`) — единственного места, где правила
тела ишью daily-обзора вшиты в промпт рана (#2885, PR #2887).

Skill-директория не git-репозиторий, поэтому апдейт skill'а может молча снять
правило. Эта копия — источник/дамп для генерации `instructions.host.md`
(хост-ревьюер вендорит метод до `## Output`): при обновлении skill'а секцию
копируют сюда, и ревью Querya-Desktop видит, сменилось ли правило.

Секция скопирована 2026-12-30 из `~/.claude/skills/security-audit/diff-review/instructions.md`
(строки 61–70).

---

## Issue body

A finding becomes an issue when a host files one. The issue title is the finding's
key: `<repo>/<key-slug>`, a short kebab-case name of the defect that stays the same
across runs. The first line of the issue body is `<repo>: <file>:<line>` — the
anchor a worker fixes against. One bullet states the essence: what breaks and why.
The body ends with the run's footer, whose `Evidence:` line names the report
committed with the run (`audit/<repo>/report-<date>.md`), or says `не найден` when
the report is gone. A title that is not the key, or a body thinner than one bullet,
is a defect of the run: fix the prompt, not the issue.