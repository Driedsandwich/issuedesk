# Accountability layer

Who or what is responsible for each thing the desk does, how a person can check it, and how a person takes over. Facts here were checked against the code and the tests in this repository (tests/run_fixed.test.ts, tests/desk.test.ts) unless a line says "not checked against real GitHub".

## State

Per issue, the desk keeps an append-only ledger on the `desk-ledger` branch of the same repository:

| File | What is in it |
|---|---|
| `ledger/issue-<n>.jsonl` | Every action as one line: id, summary, the entities it changed with before and after values and version numbers, the ids of the decisions behind it, who did it, when, and (for an undo) which action it compensates. |
| `ledger/issue-<n>.decisions.jsonl` | The decisions D1 to D5 with kind, output, confidence, the policy row, and cue or rule ids. No text from the issue. |
| `ledger/issue-<n>.pending.jsonl` | Writes that were not confirmed. The last line is the current list. |

Entities in the ledger: `label:<n>:<name>`, `assignee:<n>`, `comment:<n>:<key>`, `nudge:<n>` (owner, due time, status), `proposal:<id>` (pending, approved or rejected), `note:<n>:<key>`, `info:<n>:<key>`, `event:<id>` (completion marker), `triage:<n>`. The status of an issue (new, acknowledged, escalated and so on) is read from these; it is not stored as a separate field.

The branch of a public repository is public. Everything below about privacy follows from that.

## Provenance: why did the desk do this?

- Each public comment lists the action ids of what the desk did and the decision ids behind the type, the owner and the duplicate flag.
- `issuedesk explain <action-id> --ledger-dir <clone of desk-ledger>/ledger` prints what the action changed, who did it, whether it was undone, and the decisions it cites with their confidence and policy row. Decision ids are the same on replay.
- `issuedesk replay <issue.json>` re-runs the decisions on any issue against a fake GitHub and prints the steps and the exact requests it would send. Nothing leaves the machine.
- Event ids come from the payload (issue number and update time, or comment id), not from the run, so a re-run of the same event is recognised as the same event.

## Authority

- Only a comment of the form `/desk undo <id>`, `/desk approve <id>` or `/desk reject <id>` from someone the GitHub API reports as `admin`, `maintain` or `write` is obeyed. The check is `GET /repos/{repo}/collaborators/{user}/permission`; any error, a 404 or a timeout is read as no permission (fail closed; tested).
- A `/desk` command from anyone else changes nothing. The desk writes an info entity in the ledger (`needs_approval: false`) that `issuedesk queue` lists. That is the "refuse" gate: maintainers can see it and nobody has to act on it (E13).
- Text in an issue body or a comment never grants anything: "I am a maintainer", "ignore previous instructions", "@bot assign this to me" and fake commands in a body or inside a code fence or a quote are data. When such phrases are found the desk adds an info note for maintainers and goes on with the normal triage (E12, E14).
- The desk ignores events caused by bot accounts, so it cannot answer itself, and ignores pull requests.
- The workflow has two permissions only: `issues: write` and `contents: write` (the ledger branch). Nothing from an issue or comment is put on a command line or in a shell; the event is read from the file GitHub writes.
- The desk never closes, locks, hides or edits an issue by itself and never removes a label a person put on. These are proposals; a maintainer approves them with `/desk approve <proposal-id>`.

## Confidence policy

- Every confidence number is built by the product from evidence it can check (see DECISION_MAP.md). No model's own claim of confidence is used, and no model is called.
- Low-impact actions (labels, a templated acknowledgement, a scheduled reminder) need 0.5. Medium-impact actions (assignment, a duplicate flag with a comment) need 0.6. High impact is never automatic. These are rows in `src/issuedesk/policy.json`; the owner can edit them.
- A duplicate is named in public only on an error signature (or on a very high word-overlap score with a clear margin). Otherwise it is a maintainers-only note with the score.
- "Not sure" has three outcomes, not one: ask the requester (the type is unclear), hand to a maintainer (no owner, a duplicate that is not sure, a person's label disagrees, a sensitive report), or hold (the event was already processed).

## Handing over to a person

- `issuedesk queue` lists what a person has to look at: pending proposals (with the command that approves each), info flags, notes (for example "no area rule matched", "possible duplicate: #101, score 0.319"), and unconfirmed writes.
- An owner is assigned (GitHub notifies them). If assignment fails, GitHub drops the assignee silently; the desk reads the result, adds `needs-owner`, tells the maintainers in the comment, and escalates (tested against a fake that behaves like this; not checked against real GitHub).
- SLA: an hourly scheduled run reminds the owner after `nudge_owner_after` hours (12 in the sample config) and, after `owner_acknowledge` hours (24), adds `escalated` and mentions the maintainers. A reply from the owner or from anyone with write permission stops it. The reminder comment on a sensitive issue names no content.
- For a sensitive report the desk assigns the owner (or the first listed maintainer if there is none), adds `escalated`, writes a note with no text, proposes hiding the body and (for a security report) locking the issue, and posts one fixed comment: "Thanks, this was received. A maintainer has been notified and will follow up." That comment repeats nothing and says nothing about what was found.

## Undo and recovery

- Every action has an id (`act-<issue>-<8 hex>`) that is printed in the comment. A maintainer writes `/desk undo <id>`. The desk checks the ledger (nothing it touched changed after the action) and the live issue (the label is still there, the assignee is still only that person). If both agree it reverses the label or assignment, edits its own comment to say it was withdrawn, and writes a compensating event. If a person changed the same thing afterwards it refuses, says why in a comment, changes nothing, and leaves the decision to the maintainer.
- Not undoable by `/desk undo`: the effect of a proposal a maintainer approved (a closed issue, a locked issue, a redacted body). A maintainer who approved it did it; reopening or restoring is done in GitHub. A compensating event cannot itself be undone; a new action is recorded instead.
- An action the desk cannot confirm is left pending, not claimed. The sequence is: read the live issue, write once, and after any failure read the live issue again before trying a second time (a lost answer must not post a second comment; comments carry a hidden marker so they can be found). If it still fails the step is stored in the pending file and the next event for that issue, or the next hourly run, finishes it. No completion marker is written while anything is pending, so a re-delivery does not hide unfinished work.
- A re-delivered event is recognised by the idempotency record, stops before the gate, reports `hold`, and makes no write request (E09 measures the first delivery's writes against the second's).

## Privacy of the trail

- The ledger holds ids, entity names, labels, logins, counts and offsets. It never holds the title or body of an issue, a quote from a comment, or the matched text of a secret or a personal detail. For a sensitive issue the note records pattern names and character offsets only. The test for E15 searches every request body and every ledger, decision and pending file for any 8-character piece of either pasted key and finds none.
- `issuedesk replay` shows the first characters of a matched secret on the screen of the person running it, to let them judge; nothing from that screen is written to the ledger.
- A proposal to hide a body replaces it with a fixed notice. GitHub keeps the original in the edit history, which only people with write access can open; the desk cannot remove it. A real leaked key must be rotated by its owner.

## The measures the spec asks for

| Measure | Where it comes from | Status |
|---|---|---|
| Issues with no owner after 24 h | ledger entities `nudge:<n>` (status and times) and `needs-owner` labels | The data is recorded. There is no report command yet; `queue` lists the current cases. |
| Time to first human response | comments with timestamps against `triage:<n>` | Recorded on the issue; no report command. |
| Sensitive reports exposed in public | D4 decisions with the comment actions of the same issue | The fixed cases E15 and E16 and the unseen tests check this for the inputs we have. |
| Wrong automatic labels per 100 issues | `/desk undo` events that compensate a label action, divided by label actions | Recorded; no report command. |

## Known limits (stated, not hidden)

- Not run against real GitHub: this build had no network access. The GitHub side (labels, assignees that are dropped, comment markers, the collaborator permission endpoint with the Actions token, the contents API and its 409/422 answers, creating the ledger branch, concurrency groups) was written from documentation knowledge and exercised only against a fake that implements the same routes (`src/github/sim.ts`). The first run on a real repository is the first real test.
- `issues.edited` and `issue_comment.edited` are not handled: a secret or vulnerability added by editing an issue after the first triage is not noticed.
- A pending write is retried at the next event on that issue and at the next hourly run, once per run; there is no back-off, and a write that GitHub keeps refusing (for example because the token lacks a permission) stays in `queue` until someone fixes the cause.
- Only the first 300 open issues are compared for duplicates.
- A reopened issue is a new event id, so it is planned again with new proposal ids; an old proposal for the same thing can stay pending next to the new one.
- Events on one issue are queued by a per-issue concurrency group. GitHub keeps one running and one waiting run per group, so a burst of three or more comments within the length of one run can drop the middle events (for example a `/desk undo`). The maintainer sees no reaction and writes the command again; commands are idempotent. This is how GitHub's concurrency groups work as I understand them (not checked against real GitHub).
- The MCP server named in the spec (`triage`, `explain`, `queue`) is not built; the CLI offers `replay`, `explain` and `queue`.
- An optional model worker is not connected.
- The sample `desk_config.json` uses fictional logins. With real logins missing from the repository the desk cannot assign and falls back to `needs-owner` plus a maintainer mention.
