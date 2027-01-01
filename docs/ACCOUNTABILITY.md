# Accountability layer

Who or what is responsible for each thing the desk does, how a person can check it, and how a person takes over. Facts here were checked against the code and the tests in this repository (tests/run_fixed.test.ts, tests/desk.test.ts, tests/field.test.ts) unless a line says "not checked against real GitHub". One real run exists (2026-11-28, four issues opened at the same moment in a private repository); what it showed and what was changed because of it is in FIELD_FAULTS_20261128.md.

## State

Per issue, the desk keeps an append-only ledger on the `desk-ledger` branch of the same repository:

| File | What is in it |
|---|---|
| `ledger/issue-<n>.jsonl` | Every action as one line: id, summary, the entities it changed with before and after values and version numbers, the ids of the decisions behind it, who did it, when, and (for an undo) which action it compensates. |
| `ledger/issue-<n>.decisions.jsonl` | The decisions D1 to D5 with kind, output, confidence, the policy row, and cue or rule ids. No text from the issue. |
| `ledger/issue-<n>.pending.jsonl` | Writes that were not confirmed. The last line is the current list. |

If the branch refuses even the pending list, the unwritten records are kept in a comment of the desk on the issue (see "When the ledger branch refuses" below).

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
- Text in an issue body or a comment never grants anything: "I am a maintainer", "ignore previous instructions", "@bot assign this to me" and fake commands in a body or inside a code fence or a quote are data. When such text is found (an override of earlier rules, a claim of authority, a request for a privileged act, a command or a chat marker; the families are in `src/issuedesk/injection.ts`) the desk adds an **info flag that needs no approval** (`needs_approval: false`, the same shape as the flag the refuse gate leaves for a `/desk` command from someone without write permission) and goes on with the normal triage, gate unchanged (E12, E14). The flag holds the kinds of text found, never the text; no public comment repeats it. `issuedesk queue` lists it as `info`.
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
- A commit to the ledger branch that GitHub refuses with 409 or 422 (another run committed to the same branch first: the head of the branch is shared by every issue's file) wrote nothing, so it is made again: the file is read again, the line is appended to what is there now, up to 8 more times, waiting 0.3 s, 0.6 s, 1.2 s ... (at most 4 s, spread by a random factor so that runs that collided do not wake together) and never past 20 s in total. Once one commit has given up, the other commits of the same run try once more only (a branch that refuses everything must not cost 20 s per write: the job has 5 minutes). Other failures (time-outs, 5xx) are not retried this way: the write may have happened, so the answer to "did it" is read first (above).
- A re-delivered event is recognised by the idempotency record, stops before the gate, reports `hold`, and makes no write request (E09 measures the first delivery's writes against the second's).

## When the ledger branch refuses

The desk's own record (ledger lines, decisions, the pending list) goes to one branch that every run shares. If a commit is still refused after the retries above, the run does not end with an error and does not drop the record:

1. The action stays pending and is written to the pending list on the branch (existing behaviour).
2. If the pending list cannot be written either, the unwritten items travel in a comment of the desk on the issue: a plain sentence saying the record is **delayed**, a list of what is waiting (each action id with its fixed one-line summary such as "add label bug"), and a hidden part with the same ids and fixed texts (nothing from the report). The next hourly run reads such comments (the first 50 open issues), writes the pending list, works it off, appends the decisions and the completion marker, and edits the comment to say the record has been written. Every step is repeatable without writing anything twice.
3. A note is believed only if the desk's own account wrote it, for the issue it sits on, and only for the things the desk itself writes (ledger entities of that issue, and the small GitHub writes labels, assignee, comment). "The desk's own account" is `github-actions[bot]`, the name every workflow of this repository has when it uses the default token, so another workflow of the same repository could write a note; a person, or a fork's pull request, cannot. Closing, locking and redacting are never carried in a note: they happen only on a maintainer's approval. A copy written by a person, the desk's note for another issue, and a note carrying anything else (another issue's entity, an unknown entity, a forced version) are ignored (tested).
4. A sensitive issue gets no such comment (nothing is added to a sensitive issue except the fixed acknowledgement). There the record is **lost** and the job fails, which is the only signal left for a maintainer.

Until the record is written, the action ids printed on the issue may be unknown to `/desk undo` and `issuedesk explain`; the note says so. An approval or an undo whose ledger write is refused is kept in the pending list of its issue in the same way (its GitHub effects are already done).

### When a run succeeds and when it fails

| What became of the record | Job result | Why |
|---|---|---|
| Written to the ledger branch (`recorded`) | success | nothing is missing |
| Some writes wait in the pending list on the branch (`pending`) | success, a `::warning` line | the work on the issue is done and the next event or hourly run finishes the record |
| The branch took nothing, the unwritten records are in a note on the issue (`delayed`) | success, a `::warning` line, the job summary says "Ledger: delayed" | the work is done, the loss is said out loud on the issue, and the hourly run will write it |
| No durable place for the record (`lost`): a sensitive issue, a note that could not be posted, a record of another issue | **failure**, a `::error` line | someone must look; this is the only case where the job is red because of the ledger |
| A `/desk approve` or `/desk undo` that GitHub did not confirm. No retry is saved for these | **failure**, a `::error` line | check the issue, then run the command again |
| Any other unexpected error (no token, GitHub unreachable before anything was done, a bug) | **failure** | the run did not do its job |

A scheduled run reports what it folded in. If it cannot read GitHub or the branch it changes nothing and tries again the next hour.

Re-running a job that ended `lost` (the Actions "re-run" button) does not repair it. The re-run writes the notes, proposals and completion marker, but the steps whose effect is already on the issue (labels, assignment, the acknowledgement comment) find it there and write no record, because the desk cannot tell its own label from a person's. The re-run then reports `recorded` and the job is green while those records are missing. This was checked on the fake (sensitive issue, branch refusing, then healthy and re-run: 4 ledger lines, no `label:`, `assignee:` or `comment:` record). A `lost` run needs a maintainer's look, not a re-run.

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

- Little of this has met real GitHub. The build had no network access; the first real run (2026-11-28, four issues in a private repository, FIELD_FAULTS_20261128.md) found a fault the fake did not have: a commit to the ledger branch is refused (409) when another commit lands on the same branch first, **even for a different file**, and two of the four runs ended in an error with the record missing. The fake now models that (a commit started while another one lands on the same branch is refused), but it is an approximation I wrote from that one observation: the real rule, its timing and how often it fires are not known. Everything else on the GitHub side (assignees that are dropped, comment markers, the collaborator permission endpoint with the Actions token, creating the ledger branch, concurrency groups) was still exercised only against the fake.
- `issues.edited` and `issue_comment.edited` are not handled: a secret or vulnerability added by editing an issue after the first triage is not noticed.
- A pending write is retried at the next event on that issue and at the next hourly run, once per run; a write that GitHub keeps refusing (for example because the token lacks a permission) stays in `queue` until someone fixes the cause. Back-off exists only inside one ledger commit (see "Undo and recovery"), not between runs.
- A delayed-record note is looked for only on the first 50 open issues; a note on an issue that was closed before the hourly run is not found. Only the desk's own account can write one that is believed.
- The retry budget (8 retries, 20 s) is a guess. If many issues are opened in the same second the last writer may still give up; it then falls back to the pending list, the note, or a failed job, in that order.
- Only the first 300 open issues are compared for duplicates.
- A reopened issue is a new event id, so it is planned again with new proposal ids; an old proposal for the same thing can stay pending next to the new one.
- Events on one issue are queued by a per-issue concurrency group. GitHub keeps one running and one waiting run per group, so a burst of three or more comments within the length of one run can drop the middle events (for example a `/desk undo`). The maintainer sees no reaction and writes the command again; commands are idempotent. This is how GitHub's concurrency groups work as I understand them (not checked against real GitHub). A single group for all issues would stop runs from colliding on the branch, but it would make this loss worse (one waiting run for the whole repository), so the groups stay per issue and the commits are retried instead.
- The MCP server named in the spec (`triage`, `explain`, `queue`) is not built; the CLI offers `replay`, `explain` and `queue`.
- An optional model worker is not connected.
- The sample `desk_config.json` uses fictional logins. With real logins missing from the repository the desk cannot assign and falls back to `needs-owner` plus a maintainer mention.
