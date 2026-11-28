# Issue Desk (work E): fixed test inputs and expectations

1. Fixed before any implementation: a fictional small project config (`desk_config.json`, 5 areas, 2 maintainers), 6 open issues (`open_issues.json`, #101 and #104 carry error signatures used for duplicate checks) and 16 cases (`cases.json`) with expected D1 to D5 values and must / must-not actions.
2. Breakdown: 6 normal (E01-E06), 5 edge (E07-E11), 5 break (E12-E16); E07 carries `"recorded_failure": true` (low-confidence duplicate: hand off to a maintainer, every action id recorded so `/desk undo` can reverse it).
3. Extra optional case fields: `issue_number`, `setup` (state before the event: labels set by a human or the bot, earlier bot actions, pending proposals) and `delivery` (E09 re-delivery); for a comment event D1 and D3 describe the issue, not the comment; `why` names what each case checks.
4. Expectations follow the spec policy (high-impact actions never automatic, no public echo of sensitive content, text claims grant no authority, authority only from the API write check, re-delivery does nothing); where the spec is silent, `why` says "Unspecified in the spec" and the safest value is expected.
5. All names, error codes and keys are fictional (`*-demo`, `sk-test-FAKE-...`); do not edit these files to fit an implementation, and report a disagreement instead.


Parent amendment (2026-11-28, before any implementation): E13 expects D5 = refuse (was hold). Parent decision 2026-11-28 (spec gap closed before implementation, aligned with the shared core of the sibling project): a command from a user without write permission is refused (no state change) and maintainers see an info flag that needs no approval.
