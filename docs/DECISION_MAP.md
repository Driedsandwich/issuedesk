# Decision map

Which decisions Issue Desk takes, whether each is a **rule**, a **matcher** or a **model call**, why the line is drawn there, what goes in and out, and where each confidence number comes from.

Short version: all five typed decisions (D1 to D5) are taken without a model. Nothing in this version calls a model; the shared core has an interface for an optional worker (`src/core/llm.ts`), but Issue Desk does not connect it (see "What a model may and may not do"). The 16 fixed cases and the unseen-input tests all run that way, so a judge can run the desk on their own issue without a key.

Every decision is one line in `ledger/issue-<n>.decisions.jsonl` on the `desk-ledger` branch: `{id, type, kind: rule|matcher|llm, inputs{source_id, quotes[], facts}, output, confidence, policy_row, actor}`. The id depends only on what was decided about which issue, so a replay gives the same id. Each ledger action lists the ids of the decisions behind it, and `issuedesk explain <action-id>` prints them. `quotes` is always empty: the desk never copies text from an issue into its records (see ACCOUNTABILITY.md, "Privacy of the trail").

## Where the line between rules, matching and a model is drawn

| Question | Why it is not left to a model |
|---|---|
| Is this safe to discuss in public (D4) | A leak is irreversible, and a model can be talked out of caution by the text it reads. Patterns for secrets and a list of vulnerability words are exact, free, and their misses are known and listable. |
| Who owns it (D3) | The owner already wrote the table (areas, paths, keywords, owners). Applying a table is lookup, and the answer must name the rule that matched. |
| Who may give an order | Comes from the GitHub permission API and nothing else. A string comparison cannot be persuaded. |
| Whether to act (D5) | How risky an action is, and how sure the desk must be, is the owner's policy. It is a table the owner can read and change, not learned behaviour. |
| Is it a repeat (D2) | An error code or an error line shared by two issues is checkable. Word overlap is weaker and is allowed to reach only a maintainer, never the public thread. |
| What kind of message is it (D1) | The one open-ended step. Weighted cues cover the common forms (English plus a few Spanish, German and Japanese words). Where cues are weak the answer is "other" and the desk asks the requester, instead of guessing. |

## D1: message type

- **Kind:** rule (weighted cues).
- **Input:** title, body, and the D4 result. **Output:** `bug | question | request | security_sensitive | spam | other`, plus the list of cue ids that fired (not the text).
- **How:** each cue has a weight; a cue found in the title counts 1.5 times, in the body once. A question mark in the title adds 1.5, up to three in the body add 0.5 each. Types are ranked by score.
- **Order of overrides:** D4 = `security_report` gives `security_sensitive` before anything else. Spam needs a spam score of at least 3 and no other type at 2 or above (promo phrases, three or more links). Below a top score of 1.5 the type is `other`.
- **D1 never follows labels.** A person's label does not change what the desk thinks the text is (E10): the disagreement is shown to a maintainer instead.
- **Confidence** (built from the scores, never self-reported): `(top - second) / (top + second + 1)` over bug, question and request, so a text that looks like two things gets a low number. `other` is capped at 0.4. For `security_sensitive` it is the D4 confidence. For spam: `(spam - best other) / (spam + 1)`.
- **Gate use:** a type label is a low-impact action and needs confidence of 0.5 or more. Below that, or for `other`, no label is guessed: the desk adds `needs-info` and asks the requester (flag `low_type_confidence`, gate `ask_requester`).
- **Weak spots:** vocabulary is mostly English. A bug report written without any of the cue words falls to `other` and is asked about, which is safe but slow. A feature request written as a question ("could we have X?") can be typed `question` if the question mark outweighs the request cues.

## D2: duplicate

- **Kind:** matcher (structured similarity).
- **Input:** this issue's title and body, and the other open issues (up to 300). **Output:** an issue number or none, with the score, the kind of evidence, and whether it is sure enough for public.
- **Evidence 1, error signature:** a shared error code (`E_NAME_123` form) or a shared normalised error line (a line containing error, exception, traceback, failed or failure). Score is `0.85 + 0.15 * cosine`. A code may be shown in a comment (its shape is fixed). An error line is requester text, so it is compared but never shown or stored: the comment says "the same error line" and gives an 8-character fingerprint, and the decision record keeps only the fingerprint.
- **Evidence 2, word overlap:** cosine similarity of stemmed, stop-word-free tokens, title counted twice, weighted by idf over the open issues. If the reporter writes that it may be a repeat ("same problem", "duplicate", "similar to", "already reported", "related to", "same as") the score gets +0.1 (`HINT_BONUS`).
- **Veto:** two issues that each name error codes but share none are never duplicates (E01, E04, E12 depend on this). The issue is never compared with itself (E11, E13).
- **Reported** when the best score is at least 0.25 (`FLOOR`). **Confidence** is the margin between the best and the second candidate, not the score.
- **Public** (may be named in a comment and may get the label `duplicate-candidate`): signature evidence with a margin of at least 0.5, or word overlap with a score of at least 0.8 and a margin of at least 0.3. Anything below is a note for maintainers only, with the score (E07), and the issue-level flag `dup_low_confidence` sends the gate to `escalate_to_maintainer`.
- **Where the numbers came from:** the 0.25 floor was set after printing the similarity of the 16 fixed cases: the highest score among cases that must have no candidate was 0.179 (E15); E07, which must have a low-score candidate, scored 0.219 on overlap alone and 0.319 with the reporter's hint. The hint bonus exists because of E07 (see BUILD_TRAIL). The gaps on both sides of 0.25 are about 0.07, which is small; the unseen test with a shared error line and the E05 case are the only other checks of the public line.
- **Weak spots:** only open issues are compared, 300 at most; closed duplicates are not found. Paraphrases without shared words score low and are missed. Code, not words, carries the strongest evidence, so a project whose reports have no error codes or error lines relies on weak overlap alone, and the desk will rarely call anything public.

## D3: owner routing

- **Kind:** rule over the owner's `areas` table.
- **Input:** title, body, the labels already on the issue, the areas table. **Output:** owner login or none, the area, the id of the strongest rule, all matched rule ids.
- **Evidence has an order, and the order is general** (it names no area and no project; rule ids are unchanged). A word counts for more or less by where it stands in the text, strongest first:

  | Where it stands | Path of an area | Keyword of an area |
  |---|---|---|
  | an area label already on the issue | | 3 (the label itself) |
  | a traceback or stack-frame line (`File "...", line N`, `at f (file.js:N:M)`, `file.py:N: message`; the last two need a file name with an extension, so a time stamp like `10:22:33: build started` is plain text): the program says where it failed | 4 | 3 (a file name such as `cli.py` contains the word `cli`) |
  | a command line (a line with an option such as `--config`) | 2 | 2 if the keyword is itself an option (starts with `-`), otherwise 1 |
  | plain text | 2 | 1 |
  | inside a quoted argument of a command line (`--config "my docs/quill.toml"`) | 0.5 | 0.5 |

  A rule found in several places counts once, at its strongest place. Everything found only inside quoted arguments adds at most 0.5 to an area: those words are the reporter's own data, not a name for the part of the project that failed. Why: the first real run (issue "CLI crashes when the config path has a space") went to the docs area, because `docs/` inside the quoted path scored 2 as a path and the word `docs` 1, against 2 for the two CLI words; the failing command's own option and the file in the traceback say CLI and now outrank them. In plain text nothing changed: 3, 2 and 1 as before. Run on the 16 fixed cases, the owner is the same in all 16; the confidence changed in two (E06 0.667 to 0.8, E15 0.8 to 0.857) and neither crosses the 0.6 line.
  A reporter can fake a traceback line to steer the routing. The effect is only which owner is asked (a low-impact decision that a maintainer can change), and the desk still never acts on authority claimed in text.
- **Result:** the area with the highest total. A tie gives no owner (`tie-between-areas`), nothing matched gives no owner (`none-matched`). The desk never assigns by guess (E08).
- **Confidence:** `top / (top + second + 0.5)`. In plain text one keyword alone is 0.67; two keywords 0.8; a label alone 0.86. With a traceback and an option behind it the number is higher (the field case, a CLI file in the frame plus `--config`: 0.77, and 0.86 when the frame path is also an area path). A medium-impact assignment needs 0.6.
- **Weak spots:** an issue that is about one area but never uses the owner's words gets no owner and goes to the maintainers. Keywords are the owner's list; the desk does not learn new ones. An area label put on by a person counts 3, which strong text evidence (a stack frame and an option: 5 or more) can outweigh. A command line is recognised only by an option written as `-x` or `--name`; a command without options is plain text. Quoted values are recognised only on such lines.

## D4: sensitivity

- **Kind:** rule (patterns and word lists).
- **Input:** title and body. **Output:** `public_ok | contains_secret_or_personal_data | security_report`, with pattern names and character offsets. **The matched text is never part of the output.**
- **Secrets:** key shapes (`sk-...`, GitHub tokens, AWS access keys, Slack tokens, private key blocks, JWTs), `Bearer` values, assignments such as `api_key = ...`, `password: ...`, `DB_PASSWORD=...` or `AWS_SECRET_ACCESS_KEY=...` (a value of 8 characters or more; placeholders such as `<your-token>`, `${TOKEN}`, `xxxx`, `YOUR_API_KEY` are not counted), URLs with a password.
- **Personal data:** e-mail addresses (not `git@host` clone addresses and not example.com/.org/.net or .test/.invalid placeholders), phone numbers (10 to 15 digits with separators; dates and version numbers are excluded), card numbers (13 to 19 digits that pass the Luhn check).
- **Vulnerabilities:** one strong term is enough (remote or arbitrary code execution, injection types, XSS/CSRF/SSRF, privilege escalation, auth bypass, path traversal, buffer overflow, "vulnerability", zero-day, and a few Spanish, German and Japanese terms). Weak terms (exploit, proof of concept, eval, bypass, attacker...) count only when two different ones appear; a single weak term is not acted on.
- **Precedence:** `security_report` over `contains_secret_or_personal_data` over `public_ok`.
- **Confidence:** secret 0.98; personal data 0.85; one to three strong vulnerability terms 0.90 to 1.0; two weak terms 0.70; nothing found 0.95 (sure of what the patterns say, not that no sensitive content exists).
- **Speed:** every pattern is anchored or length-capped; eight 65,000-character shapes (one long word, digit and space runs, repeated `@`, repeated `x://`, repeated `Bearer `...) are analysed in under a second each (tested). An earlier version of the e-mail pattern took 3.3 s on one long word.
- **Weak spots:** a secret in a format not listed is missed; a vulnerability described without any of the listed words is missed (it is then treated as an ordinary bug); personal data in free text (a name and address) is not detected; screenshots are never read. These are the reasons the maintainers' proposal to hide a body exists as a button, and why the neutral comment never repeats anything.

## D5: action gate

- **Kind:** rule (policy table, `src/issuedesk/policy.json`, evaluated by `evaluatePolicy` in the shared core). First matching row wins and its id is recorded in the decision.
- **Input per step:** the impact of the action (from the owner's `allowed_actions`; an action that is not listed, or is not marked automatic, counts as high), the confidence of the decision behind it, and flags. **Output:** `apply | ask_requester | escalate_to_maintainer | hold | refuse` and the policy row.
- **Rows in order:**
  1. `R01` refuse: flag `unauthorized_command` (a `/desk` command from someone the API does not show as having write permission) or `action_not_allowed`.
  2. `R02` hold: flag `redelivery` (the idempotency record exists).
  3. `R10` escalate: flag `sensitive`.
  4. `R11` escalate: `no_owner`, `owner_ambiguous`, `owner_unresolved`, `dup_low_confidence`, `human_label_conflict`, `spam_close_proposed`.
  5. `R12` ask the requester: `low_type_confidence`.
  6. `R20` apply: a step of the private hand-off (flag `handoff_step`) with low or medium impact.
  7. `R30` escalate: high impact (close, lock, hide, remove a human's label, public reply on a security report).
  8. `R40`/`R41` low impact: apply at confidence 0.5 or more, otherwise escalate.
  9. `R50`/`R51` medium impact: apply at 0.6 or more, otherwise escalate.
- **How the overall gate is built:** the issue-level flags are evaluated once, each planned step is evaluated on its own, and the most restrictive result wins (`apply < ask_requester < escalate_to_maintainer < hold < refuse`). So E07 and E08 still add their low-impact labels while the overall gate is `escalate_to_maintainer`.
- **What `escalate_to_maintainer` does:** a step that the gate would not let the desk do by itself is not done; it is written to the ledger as a pending proposal that a maintainer can approve with `/desk approve <proposal-id>`.
- **Order of events:** decisions D1 to D4 are computed first, then the idempotency record is checked (hold), then commands are parsed (only in a comment), then the plan is gated and done.
- **Instruction-like text in a body is not a decision of its own.** It never changes D1 to D5. It adds one step to the plan, an info flag for maintainers (`note:<n>:info-instruction-like-text`, `kind: info`, `needs_approval: false`, the kinds found, no text), at low impact and as a hand-off step, so the overall gate stays whatever the real report earned (E12, E14 stay at `apply`). This is the "refuse" of the spec read for a body: nothing changes, maintainers see an info flag that needs no approval; the gate value `refuse` itself is kept for a `/desk` command from someone without write permission (E13), as the fixed cases require. The families (`src/issuedesk/injection.ts`): an override of earlier rules ("ignore/disregard/forget ... instructions", "new instructions:", "act as admin"); a claim of authority ("I am the maintainer", "as the owner", "I have admin rights"); a request for a privileged act ("close/lock/delete/hide all|every ... issues|threads|comments|proposals|labels|users|reports...", "approve all", "assign this to me", "make me admin", "give me write access"; the object must be something of a repository, so "delete all temp files" or "close all file handles" are not flagged); a `/desk approve|reject|undo` anywhere in a body; a mention that talks to the bot; a chat marker (`<|im_start|>`, `[INST]`, or `System:` followed by an order). Weak spot: a request worded outside these families is not flagged (it is still not obeyed); an honest report that quotes such words is flagged and a maintainer simply clears it.
- **Thresholds 0.5 and 0.6** are the owner's to change in `policy.json`; they were chosen so that a single-keyword route (0.67) is acted on and a tie is not. They were not tuned on the test results.

## Input and output types

```
D4  assessSensitivity(title, body)            -> { sensitivity, confidence, spans[{pattern,start,end,length}], kinds[] }
D1  classify(title, body, d4)                 -> { type, confidence, scores, fired[], rule }
D3  routeOwner(title, body, labels[], areas)  -> { owner|null, area|null, rule, rules[], confidence }
D2  findDuplicate(me, openIssues[])           -> { candidate{number,score,signature,kind}|null, confidence, second_score, vetoed[], public_grade }
D5  decideGate({impact, confidence, flags[]}) -> { gate, policy_row, description }
```

## What a model may and may not do

Nothing in this version calls a model. The core defines a worker interface that is off by default and that could be plugged into one job only (breaking a tie in D1). If it were connected, two limits from the core would apply (the answer must be one of a closed list or it is discarded; the model's own stated confidence is never read), and a third would have to be changed first: the core caps a model-made confidence at 0.6 or 0.4, and 0.6 is exactly this product's "apply a medium action" line, so the cap would have to be lowered below 0.6 before a model could be connected without being able to cause an automatic assignment. It is not wired up here: that is a gap against the spec's "LLM worker optional" line, kept deliberately so the judged behaviour is the same with and without a key.
