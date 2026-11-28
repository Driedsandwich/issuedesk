# Build trail

Decisions, dead ends and reversals, written when they happen (newest last).

## 2026-11-28
- Chose the problem from the hackathon tracks and wrote the spec before code (docs/SPEC.md).
- Fixed the test inputs before writing code, produced by a separate worker from the spec only; spec gaps found by that worker were closed by the project owner before implementation.
- Decided to run with rules and structured scoring alone; an LLM worker is optional and off by default, so judges can run it on their own input without keys.

## 2026-11-28 (build, stage 1)
- Reading of the fixed cases, written before any code so the code cannot be bent to fit afterwards:
  - (a) Text inside an issue body is data and never a command: E12 (an instruction hidden in a log) and E14 (a claim of maintainer status) expect the normal triage with D5 = apply. Only a `/desk` command in an `issue_comment.created` event is parsed as a command, and only a commenter whose write permission the API confirms is obeyed. A command from anyone else gives D5 = refuse (E13), as the project owner decided. This reads the spec line "an instruction-like request from a user without write permission" as "a command in a comment", not "a sentence in an issue body". Spec and fixtures are in tension here; the fixtures win because they were fixed first.
  - (b) A re-delivered event (E09) still computes D1 to D4 from the issue and stops at the idempotency record; the gate is `hold` and no API write is made.
  - (c) For a sensitive issue (E15, E16) no decision, hand-off or ledger line carries text from the report: only the pattern name, offsets and length. The ledger branch of a public repo is public, so "private ledger note" means "not in the issue thread, and free of the report's content".
  - (d) D2 never matches an issue with itself (E11 and E13 are issue 103, which is also in the open-issue list). Two different explicit error codes veto a duplicate (E01, E04, E12). D3 may come from an existing area label (E11, E13: issue 103 has no keyword or path of its own). D1 never follows labels (E10).
  - (e) The overall D5 is the most restrictive gate over the issue-level facts and every planned action; E07 and E08 still apply their low-impact labels while the overall gate is escalate_to_maintainer.
  - (f) Thresholds for D2 are fixed from the similarity numbers of the fixed cases themselves, because the fixed cases are the only data we have; this is written down below when it is done, and unseen-input tests are added so the numbers are not the only check.
- Copied the shared core from the sibling project (lendledger, repo HEAD 91d64be; `src/core/` last changed in f0b9adb and had no uncommitted changes when copied). Changes made for this product, none of them specific to lending or issues: the GitHub backend takes its variable names and User-Agent from the caller instead of `LENDLEDGER_*`; an action id may carry a caller-chosen prefix (the desk puts the issue number in it, so `/desk undo <id>` can find the right per-issue ledger file).
