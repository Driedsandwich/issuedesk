# Issue Desk (working name)

An inbox that knows who owes a reply. It triages real GitHub issues, routes each to an owner, never repeats a security report or a pasted secret in public, and hands anything risky to a maintainer. It runs as a GitHub Actions workflow; no server, no new accounts, no model and no API key.

Built for the StudentChakra hackathon "Agents that act. Systems that answer." (Track 04, Community and operations, "Messages nobody answers").

Status: stage 1 built (28 Nov 2026). Read `docs/SPEC.md` for the idea, `docs/TEST_RESULTS.md` for what was tested, `docs/DECISION_MAP.md` and `docs/ACCOUNTABILITY.md` for how it decides and who is responsible, `docs/BUILD_TRAIL.md` for decisions and dead ends. First run on real GitHub on 28 Nov 2026 (four issues opened at once): it found a race on the ledger branch, a wrong area, and a missing info flag; the faults and fixes are in `docs/FIELD_FAULTS_20261128.md`.

## What it does with an issue

1. Reads the live issue as data. Decides type (D1), duplicate (D2), owner (D3) and sensitivity (D4); the gate (D5) says what it may do by itself.
2. Adds labels, assigns the owner, schedules a reminder, and posts one comment that says what it did, why, and the action ids.
3. A sensitive report (secret, personal data, vulnerability) gets one fixed neutral comment and a private hand-off. Closing, locking, hiding and removing a person's label are only ever proposed.
4. A maintainer controls it from a comment: `/desk undo <action-id>`, `/desk approve <proposal-id>`, `/desk reject <proposal-id>`. Permission comes from the GitHub API, never from text.

## Try it without GitHub

```
npm install
npm test                                  # type check, build, then the fixed cases plus unseen inputs, failures, undo, SLA and the ledger branch
node dist/cli.js replay tests/fixed/cases.json --case E05 --config tests/fixed/desk_config.json --open tests/fixed/open_issues.json
```

`replay` takes one issue as JSON: a plain `{"title": "...", "body": "..."}`, one case object, or the fixed cases file with `--case <id>`. It runs the real code against a fake GitHub and prints the decisions, the gate, the steps, the requests it would send and the comment it would post:

```
node dist/cli.js replay my_issue.json --config tests/fixed/desk_config.json --open tests/fixed/open_issues.json --save-ledger ./dry_ledger
node dist/cli.js explain <action-id> --ledger-dir ./dry_ledger --config tests/fixed/desk_config.json
node dist/cli.js queue --ledger-dir ./dry_ledger --config tests/fixed/desk_config.json
```

## Install on a repository

Copy `.github/workflows/issuedesk.yml`, `.github/desk_config.json`, `package.json`, `package-lock.json`, `scripts/`, `src/` and `tsconfig.json`. Edit `.github/desk_config.json`: areas, owners (real GitHub logins), labels, SLA hours, maintainers. The sample config uses fictional logins from the test set. The workflow needs `issues: write` and `contents: write` only; the ledger is committed to a branch called `desk-ledger`, which is public if the repository is public, and holds no text from issues.

## License

[MIT License](LICENSE).
