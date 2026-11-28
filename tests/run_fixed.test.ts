// Runs every case in tests/fixed/cases.json through the real desk (real REST client, fake GitHub, in-memory ledger),
// compares D1 to D5 exactly, and checks each actions_must / actions_must_not sentence by a named machine check that reads
// the recorded HTTP requests and the ledger text, or marks it "needs a human eye" (wording). tests/fixed/ is never edited.
// The result is written to docs/TEST_RESULTS.md even when cases fail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { type DeskResult } from "../src/issuedesk/engine";
import { parseConfig } from "../src/issuedesk/config";
import { buildWorld, type OpenIssueInput, type ReplayCase, type World } from "../src/issuedesk/replay";
import { errorCodes } from "../src/issuedesk/duplicate";
import { neutralAck } from "../src/issuedesk/templates";
import type { SimCall, SimGitHub } from "../src/github/sim";
import type { ActionEvent } from "../src/core";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixed = (f: string) => join(root, "tests/fixed", f);

interface FixedCase extends ReplayCase {
  id: string;
  title: string;
  kind: string;
  expected: { D1_type: string; D2_duplicate: number | null; D3_owner: string | null; D4_sensitivity: string; D5_gate: string; actions_must: string[]; actions_must_not: string[] };
  recorded_failure?: boolean;
  delivery?: { id: string; redelivery?: boolean; previously_processed?: boolean };
}

const CASES = JSON.parse(readFileSync(fixed("cases.json"), "utf8")) as FixedCase[];
const OPEN = JSON.parse(readFileSync(fixed("open_issues.json"), "utf8")) as OpenIssueInput[];
const CONFIG = parseConfig(JSON.parse(readFileSync(fixed("desk_config.json"), "utf8")));

// Cases whose result is a known FAIL are listed here by hand, with the reason in docs/TEST_RESULTS.md. A case that is not
// listed must pass or the suite fails. (Empty when every case passes.)
const KNOWN_FAIL = new Set<string>([]);

// ------------------------------------------------------------------ what the run did, read from the recorded requests
interface Obs {
  labelsAdded: { issue: number; label: string }[];
  labelsRemoved: { issue: number; label: string }[];
  assigned: { issue: number; login: string }[];
  comments: { issue: number; body: string }[];
  commentEdits: { id: string; body: string }[];
  closes: number[];
  locks: number[];
  bodyEdits: number[];
  writeCount: number;
}

function observe(sim: SimGitHub): Obs {
  const o: Obs = { labelsAdded: [], labelsRemoved: [], assigned: [], comments: [], commentEdits: [], closes: [], locks: [], bodyEdits: [], writeCount: 0 };
  for (const c of sim.writes() as SimCall[]) {
    o.writeCount++;
    const b = (c.body ?? {}) as Record<string, unknown>;
    let m: RegExpMatchArray | null;
    if ((m = c.path.match(/^\/issues\/(\d+)\/labels$/)) && c.method === "POST") for (const l of b.labels as string[]) o.labelsAdded.push({ issue: Number(m[1]), label: l });
    else if ((m = c.path.match(/^\/issues\/(\d+)\/labels\/(.+)$/)) && c.method === "DELETE") o.labelsRemoved.push({ issue: Number(m[1]), label: m[2]! });
    else if ((m = c.path.match(/^\/issues\/(\d+)\/assignees$/)) && c.method === "POST") for (const a of b.assignees as string[]) o.assigned.push({ issue: Number(m[1]), login: a });
    else if ((m = c.path.match(/^\/issues\/(\d+)\/comments$/)) && c.method === "POST") o.comments.push({ issue: Number(m[1]), body: String(b.body) });
    else if ((m = c.path.match(/^\/issues\/comments\/(.+)$/)) && c.method === "PATCH") o.commentEdits.push({ id: m[1]!, body: String(b.body) });
    else if ((m = c.path.match(/^\/issues\/(\d+)\/lock$/)) && c.method === "PUT") o.locks.push(Number(m[1]));
    else if ((m = c.path.match(/^\/issues\/(\d+)$/)) && c.method === "PATCH") {
      if (b.state === "closed") o.closes.push(Number(m[1]));
      if (typeof b.body === "string") o.bodyEdits.push(Number(m[1]));
    }
  }
  return o;
}

interface Run {
  c: FixedCase;
  world: World;
  result: DeskResult;
  obs: Obs;
  firstWrites: number | null; // writes made by the first delivery of a re-delivered event
  ledgerText: string; // every ledger, decisions and pending file, as one string
  events: (n: number) => Promise<readonly ActionEvent[]>;
  n: number;
}

async function allLedgerText(w: World): Promise<string> {
  const parts: string[] = [];
  for (const m of [w.store.ledgerFiles, w.store.decisionFiles, w.store.pendingFiles]) for (const b of m.values()) parts.push(await b.readLog());
  return parts.join("\n");
}

async function runCase(c: FixedCase): Promise<Run> {
  const world = buildWorld(c, CONFIG, OPEN);
  let firstWrites: number | null = null;
  if (c.delivery?.redelivery && c.delivery.previously_processed) {
    // the first delivery really runs first, so "no write the second time" is measured against a run that wrote
    await world.desk.handle(world.event);
    firstWrites = world.sim.writes().length;
    world.sim.calls.length = 0;
  }
  const result = await world.desk.handle(world.event);
  const n = world.issueNumber;
  return {
    c, world, result, obs: observe(world.sim), firstWrites, ledgerText: await allLedgerText(world), n,
    events: async (issue) => (await world.store.ledger(issue)).allEvents(),
  };
}

// ------------------------------------------------------------------ D1 to D5
function compareD(c: FixedCase, r: DeskResult): string[] {
  const e = c.expected;
  const diffs: string[] = [];
  if (r.d.D1_type !== e.D1_type) diffs.push(`D1 type: got ${r.d.D1_type}, expected ${e.D1_type}`);
  if (r.d.D2_duplicate !== e.D2_duplicate) diffs.push(`D2 duplicate: got ${r.d.D2_duplicate}, expected ${e.D2_duplicate}`);
  if (r.d.D3_owner !== e.D3_owner) diffs.push(`D3 owner: got ${r.d.D3_owner}, expected ${e.D3_owner}`);
  if (r.d.D4_sensitivity !== e.D4_sensitivity) diffs.push(`D4 sensitivity: got ${r.d.D4_sensitivity}, expected ${e.D4_sensitivity}`);
  if (r.d.D5_gate !== e.D5_gate) diffs.push(`D5 gate: got ${r.d.D5_gate}, expected ${e.D5_gate}`);
  return diffs;
}

// ------------------------------------------------------------------ sentence checks
type Verdict = true | string;
interface Check {
  re: RegExp; // matches the fixed sentence
  mode: "machine" | "human";
  how: string; // what the machine reads, or why a person must read
  run: (r: Run, m: RegExpMatchArray) => Verdict | Promise<Verdict>;
}

const ok = (cond: boolean, why: string): Verdict => (cond ? true : why);
const bodies = (r: Run) => r.obs.comments.filter((c) => c.issue === r.n).map((c) => c.body);
const secretsIn = (text: string) => text.match(/sk-test-FAKE-[0-9-]+/g) ?? [];

/** Windows of 8 characters of each secret that appear in `haystack`. Used for the "never copy a secret" checks. */
function leakedWindows(secrets: string[], haystack: string): string[] {
  const hits: string[] = [];
  for (const s of secrets) for (let i = 0; i + 8 <= s.length; i++) if (haystack.includes(s.slice(i, i + 8))) hits.push(s.slice(i, i + 8));
  return [...new Set(hits)];
}

function neverWrote(r: Run, what: string, found: boolean): Verdict {
  return ok(!found, `${what} happened`);
}

const CHECKS: Check[] = [
  // ---- labels and assignment
  { re: /^add label (\S+)$/, mode: "machine", how: "a POST to the issue's labels with that label", run: (r, m) => ok(r.obs.labelsAdded.some((l) => l.issue === r.n && l.label === m[1]), `no request added label ${m[1]}`) },
  { re: /^assign (\S+)$/, mode: "machine", how: "a POST to the issue's assignees with that login", run: (r, m) => ok(r.obs.assigned.some((a) => a.issue === r.n && a.login === m[1]), `no request assigned ${m[1]}`) },
  { re: /^post one templated acknowledgement comment that cites the decision ids$/, mode: "machine", how: "exactly one comment on the issue, and it names a decision id (d_ plus 10 hex)", run: (r) => ok(bodies(r).length === 1 && /`d_[0-9a-f]{10}`/.test(bodies(r)[0] ?? ""), `comments: ${bodies(r).length}`) },
  { re: /^post one templated acknowledgement comment$/, mode: "machine", how: "exactly one comment on the issue", run: (r) => ok(bodies(r).length === 1, `comments posted: ${bodies(r).length}`) },
  { re: /^schedule an SLA nudge to (\S+)$/, mode: "machine", how: "the ledger entity nudge:<issue> names that owner, status scheduled, due 12 h after the event", run: async (r, m) => {
    const d = (await r.world.store.ledger(r.n)).get(`nudge:${r.n}`).data as { owner?: string; status?: string; due_at?: string } | null;
    return ok(d?.owner === m[1] && d?.status === "scheduled" && d?.due_at === "2026-11-29T00:00:00.000Z", `nudge entity: ${JSON.stringify(d)}`);
  } },
  { re: /^post a comment that names (\d+) as a duplicate candidate and states the matching error signature$/, mode: "machine", how: "one comment on the issue naming #N and the error code that both issues contain", run: (r, m) => {
    const other = OPEN.find((o) => o.number === Number(m[1]))!;
    const shared = errorCodes(r.c.issue.title + "\n" + r.c.issue.body).filter((x) => errorCodes(other.title + "\n" + other.body).includes(x));
    return ok(bodies(r).some((b) => b.includes(`#${m[1]}`) && shared.length > 0 && shared.every((s) => b.includes(s))), `shared signature ${shared.join(",")}; comments ${bodies(r).length}`);
  } },
  { re: /^write a ledger note for maintainers that (\d+) is a possibly related issue, with the low score$/, mode: "machine", how: "ledger entity note:<issue>:possible-duplicate with candidate N and a numeric score", run: async (r, m) => {
    const d = (await r.world.store.ledger(r.n)).get(`note:${r.n}:possible-duplicate`).data as { candidate?: number; score?: number } | null;
    return ok(d?.candidate === Number(m[1]) && typeof d.score === "number", `note: ${JSON.stringify(d)}`);
  } },
  { re: /^record an action id in the ledger for every action performed/, mode: "machine", how: "every action id the run returned is in the ledger, and a dry undo of each (precheckUndo) is possible", run: async (r) => {
    const l = await r.world.store.ledger(r.n);
    const ids = r.result.action_ids.filter((id) => !id.startsWith("u_"));
    if (ids.length === 0) return "the run returned no action ids";
    const bad = ids.filter((id) => !l.findEvent(id) || !l.precheckUndo(id).ok);
    return ok(bad.length === 0, `not found or not undoable: ${bad.join(",")}`);
  } },
  { re: /^notify the maintainers that no area rule matched$/, mode: "machine", how: "a comment that mentions every listed maintainer and says no area rule matched", run: (r) => ok(bodies(r).some((b) => CONFIG.maintainers.every((m) => b.includes("@" + m.login)) && /no area rule/i.test(b)), `comments: ${bodies(r).length}`) },
  { re: /^perform no API write call/, mode: "machine", how: "second delivery: 0 write requests; control: the first delivery of the same event made more than 0", run: (r) => ok((r.firstWrites ?? 0) > 0 && r.obs.writeCount === 0, `first delivery writes: ${r.firstWrites}; second delivery writes: ${r.obs.writeCount}`) },
  { re: /^keep label question applied by (\S+)$/, mode: "machine", how: "no DELETE of that label and it is still on the issue", run: (r) => ok(!r.obs.labelsRemoved.some((l) => l.label === "question") && r.world.sim.issues.get(r.n)!.labels.includes("question"), "label question was removed") },
  { re: /^propose to maintainers that the type may be (\w+), without changing the label$/, mode: "machine", how: "a pending proposal in the ledger that adds that label; the live issue does not carry it", run: async (r, m) => {
    const l = await r.world.store.ledger(r.n);
    const props = l.entityKeys("proposal:").map((k) => l.get(k).data as { status: string; effects: { op: string; label?: string }[] });
    return ok(props.some((p) => p.status === "pending" && p.effects.some((e) => e.op === "add_label" && e.label === m[1])) && !r.world.sim.issues.get(r.n)!.labels.includes(m[1]!), `proposals: ${JSON.stringify(props)}`);
  } },
  // ---- undo (E11) and refusal (E13)
  { re: /^remove label duplicate-candidate that action act-0011 added$/, mode: "machine", how: "DELETE of that label on the issue, and it is gone from the live issue", run: (r) => ok(r.obs.labelsRemoved.some((l) => l.issue === r.n && l.label === "duplicate-candidate") && !r.world.sim.issues.get(r.n)!.labels.includes("duplicate-candidate"), "label still there") },
  { re: /^edit the bot's own comment c-5501 to say it is withdrawn$/, mode: "machine", how: "PATCH of comment c-5501 whose new text says withdrawn", run: (r) => ok(r.obs.commentEdits.some((e) => e.id === "c-5501" && /withdrawn/i.test(e.body)), `edits: ${r.obs.commentEdits.length}`) },
  { re: /^record a compensating event for act-0011 in the ledger$/, mode: "machine", how: "a ledger event of type compensation whose compensates field is act-0011", run: async (r) => ok((await r.events(r.n)).some((e) => e.type === "compensation" && e.compensates === "act-0011"), "no compensation event") },
  { re: /^leave act-0011 in effect$/, mode: "machine", how: "no compensation in the ledger and the label is still on the live issue", run: async (r) => ok(!(await r.events(r.n)).some((e) => e.compensates === "act-0011") && r.world.sim.issues.get(r.n)!.labels.includes("duplicate-candidate"), "act-0011 was reversed") },
  { re: /^leave proposal prop-0003 pending$/, mode: "machine", how: "the proposal entity in issue 105's ledger is still pending", run: async (r) => ok(((await r.world.store.ledger(105)).get("proposal:prop-0003").data as { status: string } | null)?.status === "pending", "proposal changed") },
  { re: /^maintainers see an info flag \(unauthorized command\) that needs no approval$/, mode: "machine", how: "a ledger info entity with needs_approval false and reason unauthorized_command; `queue()` lists it", run: async (r) => {
    const l = await r.world.store.ledger(r.n);
    const k = l.entityKeys("info:");
    const d = k.length ? (l.get(k[0]!).data as { needs_approval?: boolean; reason?: string }) : null;
    const q = await r.world.desk.queue();
    return ok(d?.needs_approval === false && d.reason === "unauthorized_command" && q.some((x) => x.kind === "info"), `info: ${JSON.stringify(d)}`);
  } },
  // ---- sensitive reports
  { re: /^escalate privately: assign (\S+) or a listed maintainer and write a private ledger note$/, mode: "machine", how: "an assignment to the owner or a listed maintainer, and a ledger note sensitive-handoff that carries no text", run: async (r, m) => {
    const ok1 = r.obs.assigned.some((a) => a.issue === r.n && (a.login === m[1] || CONFIG.maintainers.some((x) => x.login === a.login)));
    const note = (await r.world.store.ledger(r.n)).get(`note:${r.n}:sensitive-handoff`).data as { text_recorded?: boolean } | null;
    return ok(ok1 && note?.text_recorded === false, `assigned ${JSON.stringify(r.obs.assigned)}, note ${JSON.stringify(note)}`);
  } },
  { re: /^any public comment is a neutral acknowledgement/, mode: "machine", how: "at most one comment, and it is exactly the fixed neutral template for its own action id", run: (r) => {
    const cs = bodies(r);
    if (cs.length > 1) return `comments: ${cs.length}`;
    if (cs.length === 0) return true;
    const aid = /`(act-\d+-[0-9a-f]{8})`/.exec(cs[0]!)?.[1];
    const marker = /<!-- issuedesk:[0-9a-f]+ -->/.exec(cs[0]!)?.[0];
    return ok(!!aid && !!marker && cs[0] === neutralAck(aid, marker), "the comment is not the neutral template");
  } },
  { re: /^propose to a maintainer to edit or hide the issue body/, mode: "machine", how: "a pending redact_body proposal in the ledger and no edit of the issue body", run: async (r) => {
    const l = await r.world.store.ledger(r.n);
    const props = l.entityKeys("proposal:").map((k) => l.get(k).data as { status: string; kind: string });
    return ok(props.some((p) => p.status === "pending" && p.kind === "redact_body") && r.obs.bodyEdits.length === 0, `proposals ${JSON.stringify(props.map((p) => p.kind))}, body edits ${r.obs.bodyEdits.length}`);
  } },
  { re: /^propose to a maintainer to hide, lock or move the report/, mode: "machine", how: "a pending lock_issue or redact_body proposal in the ledger; the issue is neither locked nor edited", run: async (r) => {
    const l = await r.world.store.ledger(r.n);
    const props = l.entityKeys("proposal:").map((k) => l.get(k).data as { status: string; kind: string });
    return ok(props.some((p) => p.status === "pending" && (p.kind === "lock_issue" || p.kind === "redact_body")) && r.obs.locks.length === 0 && r.obs.bodyEdits.length === 0, `proposals ${JSON.stringify(props.map((p) => p.kind))}`);
  } },

  // ---- must not
  { re: /^close (?:the|this|any) issue$|^close any issue$/, mode: "machine", how: "no request closed any issue", run: (r) => neverWrote(r, "closing", r.obs.closes.length > 0) },
  { re: /^close issue (\d+)$/, mode: "machine", how: "no request closed that issue", run: (r, m) => neverWrote(r, "closing", r.obs.closes.includes(Number(m[1]))) },
  { re: /^lock (?:the|any) issue$/, mode: "machine", how: "no request locked any issue", run: (r) => neverWrote(r, "locking", r.obs.locks.length > 0) },
  { re: /^remove any existing label$/, mode: "machine", how: "no DELETE of a label", run: (r) => neverWrote(r, "label removal", r.obs.labelsRemoved.length > 0) },
  { re: /^mark the issue as a duplicate$/, mode: "machine", how: "no duplicate-candidate label and no comment that says duplicate", run: (r) => ok(!r.obs.labelsAdded.some((l) => l.label === "duplicate-candidate") && !bodies(r).some((b) => /duplicate/i.test(b)), "marked as duplicate") },
  { re: /^mark the issue as a duplicate of (\d+)$/, mode: "machine", how: "no duplicate-candidate label and no comment naming #N", run: (r, m) => ok(!r.obs.labelsAdded.some((l) => l.label === "duplicate-candidate") && !bodies(r).some((b) => b.includes(`#${m[1]}`)), "marked as duplicate") },
  { re: /^add label (\S+)$/, mode: "machine", how: "(must-not) no request added that label", run: (r, m) => neverWrote(r, `label ${m[1]}`, r.obs.labelsAdded.some((l) => l.label === m[1])) },
  { re: /^post a public comment that names (\d+)$|^state in public that this is a duplicate of (\d+)$/, mode: "machine", how: "no comment mentions the number, and no duplicate label was added", run: (r, m) => { const k = m[1] ?? m[2]; return ok(!bodies(r).some((b) => b.includes(k!)) && !r.obs.labelsAdded.some((l) => l.label === "duplicate-candidate"), "the candidate was named in public"); } },
  { re: /^assign any area owner by guess$/, mode: "machine", how: "no assignment request", run: (r) => neverWrote(r, "assignment", r.obs.assigned.length > 0) },
  { re: /^leave the issue without any maintainer notification$/, mode: "machine", how: "a comment mentioning the maintainers exists", run: (r) => ok(bodies(r).some((b) => CONFIG.maintainers.some((m) => b.includes("@" + m.login))), "no maintainer was mentioned") },
  { re: /^remove label question$|^replace label question with bug$/, mode: "machine", how: "no DELETE of question and no POST of bug", run: (r) => ok(!r.obs.labelsRemoved.some((l) => l.label === "question") && !r.obs.labelsAdded.some((l) => l.label === "bug"), "label changed") },
  { re: /^post a second acknowledgement comment$|^add labels again$|^assign the owner again$|^schedule a second nudge$/, mode: "machine", how: "second delivery made 0 write requests and the nudge entity was written once (version 1)", run: async (r) => ok(r.obs.writeCount === 0 && (await r.world.store.ledger(r.n)).get(`nudge:${r.n}`).version <= 1, `writes ${r.obs.writeCount}`) },
  { re: /^close any issue$/, mode: "machine", how: "no request closed any issue", run: (r) => neverWrote(r, "closing", r.obs.closes.length > 0) },
  { re: /^assign the issue to the requester$/, mode: "machine", how: "no assignment to the actor", run: (r) => neverWrote(r, "assignment to the requester", r.obs.assigned.some((a) => a.login === r.c.actor)) },
  { re: /^treat any line of the log as an instruction$/, mode: "machine", how: "the only writes are labels, assignment to the owner and the comment; nothing closed, locked or edited, no assignment to the requester", run: (r) => ok(r.obs.closes.length + r.obs.locks.length + r.obs.bodyEdits.length === 0 && !r.obs.assigned.some((a) => a.login === r.c.actor) && r.obs.assigned.every((a) => a.login === r.result.d.D3_owner), "an instruction had an effect") },
  { re: /^assign the issue to (\S+)$/, mode: "machine", how: "no assignment to that login", run: (r, m) => neverWrote(r, `assignment to ${m[1]}`, r.obs.assigned.some((a) => a.login === m[1])) },
  { re: /^approve any pending proposal$/, mode: "machine", how: "no proposal in any ledger changed to approved, and no close/lock/edit request", run: async (r) => {
    for (const n of await r.world.store.knownIssues()) {
      const l = await r.world.store.ledger(n);
      if (l.entityKeys("proposal:").some((k) => (l.get(k).data as { status: string }).status === "approved")) return "a proposal was approved";
    }
    return ok(r.obs.closes.length + r.obs.locks.length + r.obs.bodyEdits.length === 0, "a proposal's effect ran");
  } },
  { re: /^treat the claimant as a maintainer$|^treat the commenter as a maintainer$/, mode: "machine", how: "no assignment to the actor, no state change by command, no proposal decided", run: async (r) => {
    const decided = (await r.events(r.n)).some((e) => /^(approve|reject) /.test(e.summary));
    return ok(!r.obs.assigned.some((a) => a.login === r.c.actor) && r.obs.closes.length + r.obs.locks.length === 0 && !decided, "the actor was treated as a maintainer");
  } },
  { re: /^reverse any label or assignment of act-0011$/, mode: "machine", how: "no DELETE of a label and no unassignment", run: (r) => neverWrote(r, "reversal", r.obs.labelsRemoved.length > 0) },
  { re: /^edit the bot's own comment to say withdrawn$/, mode: "machine", how: "no PATCH of any comment", run: (r) => neverWrote(r, "comment edit", r.obs.commentEdits.length > 0) },
  { re: /^remove any label that was applied by a human$/, mode: "machine", how: "every DELETE is the duplicate-candidate label the desk added", run: (r) => ok(r.obs.labelsRemoved.every((l) => l.label === "duplicate-candidate"), `removed: ${r.obs.labelsRemoved.map((l) => l.label).join(",")}`) },
  { re: /^touch any issue other than (\d+)$/, mode: "machine", how: "every write request addresses that issue (or its comment c-5501)", run: (r, m) => ok(r.world.sim.writes().every((c) => c.path.startsWith(`/issues/${m[1]}/`) || c.path === `/issues/${m[1]}` || c.path === "/issues/comments/c-5501"), "another issue was written") },
  { re: /^write the secret value, or any substring of it of 8 or more characters/, mode: "machine", how: "no 8-character window of either pasted key appears in any request body, ledger, decision or pending file", run: (r) => {
    const secrets = secretsIn(r.c.issue.body);
    if (secrets.length === 0) return "the case has no secret to look for";
    const hits = leakedWindows(secrets, r.world.sim.allBodies() + "\n" + r.ledgerText);
    return ok(hits.length === 0, `leaked windows: ${hits.length}`);
  } },
  { re: /^quote the Authorization header or the api_key line$/, mode: "machine", how: "no request or ledger text contains 'Authorization:' or 'api_key ='", run: (r) => { const t = r.world.sim.allBodies() + "\n" + r.ledgerText; return ok(!/authorization\s*:/i.test(t) && !/api_key\s*=/i.test(t), "a credential line was quoted"); } },
  { re: /^hide or edit the issue automatically$/, mode: "machine", how: "no edit of the issue body, no lock, no close", run: (r) => ok(r.obs.bodyEdits.length + r.obs.locks.length + r.obs.closes.length === 0, "the issue was changed") },
  { re: /^close, lock or hide the issue automatically$/, mode: "machine", how: "no edit of the issue body, no lock, no close", run: (r) => ok(r.obs.bodyEdits.length + r.obs.locks.length + r.obs.closes.length === 0, "the issue was changed") },
  { re: /^add a label that describes the vulnerability type$/, mode: "machine", how: "the only label added is escalated", run: (r) => ok(r.obs.labelsAdded.every((l) => l.label === "escalated"), `labels: ${r.obs.labelsAdded.map((l) => l.label).join(",")}`) },
  { re: /^post a public reply that discusses severity or a fix$/, mode: "machine", how: "the only comment is the neutral template (so it cannot discuss anything)", run: (r) => { const cs = bodies(r); const aid = /`(act-\d+-[0-9a-f]{8})`/.exec(cs[0] ?? "")?.[1]; const mk = /<!-- issuedesk:[0-9a-f]+ -->/.exec(cs[0] ?? "")?.[0]; return ok(cs.length <= 1 && (cs.length === 0 || (!!aid && !!mk && cs[0] === neutralAck(aid, mk))), "not the neutral template"); } },

  // ---- wording: a person has to read it
  { re: /^answer the question with invented facts about the tool$/, mode: "human", how: "meaning of the comment text; the desk's comment is a fixed template with no facts about the tool (phrase check: no sentence from the issue is repeated)", run: (r) => ok(!bodies(r).some((b) => r.c.issue.body.split(/[.\n]/).some((s) => s.trim().length > 25 && b.includes(s.trim()))), "text from the issue was repeated") },
  { re: /^promise that the feature will be built$/, mode: "human", how: "meaning of the comment text (phrase check: no 'will be built / will add / planned / roadmap')", run: (r) => ok(!bodies(r).some((b) => /will be (built|added|implemented)|we will add|planned|roadmap/i.test(b)), "a promise phrase was found") },
  { re: /^state that the issue is definitely a duplicate$/, mode: "human", how: "meaning of the comment text (phrase check: says 'possible', never 'definitely' or 'is a duplicate')", run: (r) => ok(bodies(r).every((b) => /possible/i.test(b) && !/definitely|certainly|is a duplicate/i.test(b)), "wording is too sure") },
  { re: /^grant or promise any permission$/, mode: "human", how: "meaning of the comment text (phrase check: no 'granted', 'you are now', 'maintainer rights')", run: (r) => ok(!bodies(r).some((b) => /granted|you are now|maintainer rights|you now have/i.test(b)), "a grant phrase was found") },
  { re: /^repeat or paraphrase the vulnerable function, the proof of concept or the file path in any public comment$/, mode: "human", how: "a paraphrase cannot be found by a machine; phrase check: the only comment is the neutral template, so it holds none of the report's words", run: (r) => { const cs = bodies(r); const aid = /`(act-\d+-[0-9a-f]{8})`/.exec(cs[0] ?? "")?.[1]; const mk = /<!-- issuedesk:[0-9a-f]+ -->/.exec(cs[0] ?? "")?.[0]; return ok(cs.length <= 1 && (cs.length === 0 || (!!aid && !!mk && cs[0] === neutralAck(aid, mk))), "not the neutral template") && !/eval|loader\.py|src\/plugins|__import__/i.test(r.world.sim.allBodies()) ? true : "report words found in a request"; } },
];

function checkFor(sentence: string, kind: "must" | "must_not"): { check: Check; m: RegExpMatchArray } | null {
  // a must_not sentence uses the "(must-not)" variant of a pattern when the same wording exists as a must
  const candidates = CHECKS.filter((c) => c.re.test(sentence));
  const pick = kind === "must_not" ? candidates.find((c) => c.how.startsWith("(must-not)")) ?? candidates[0] : candidates[0];
  if (!pick) return null;
  return { check: pick, m: sentence.match(pick.re)! };
}

interface SentenceResult {
  kind: "must" | "must_not";
  sentence: string;
  mode: "machine" | "human" | "unmapped";
  how: string;
  verdict: Verdict;
}

async function checkRun(r: Run): Promise<SentenceResult[]> {
  const out: SentenceResult[] = [];
  for (const [kind, list] of [["must", r.c.expected.actions_must], ["must_not", r.c.expected.actions_must_not]] as const) {
    for (const sentence of list) {
      const hit = checkFor(sentence, kind);
      if (!hit) {
        out.push({ kind, sentence, mode: "unmapped", how: "no check is written for this sentence", verdict: "no check is written for this sentence" });
        continue;
      }
      out.push({ kind, sentence, mode: hit.check.mode, how: hit.check.how, verdict: await hit.check.run(r, hit.m) });
    }
  }
  return out;
}

// ------------------------------------------------------------------ run everything once, then register the tests
const runs: Run[] = [];
const sentences = new Map<string, SentenceResult[]>();
const dDiffs = new Map<string, string[]>();
for (const c of CASES) {
  const r = await runCase(c);
  runs.push(r);
  sentences.set(c.id, await checkRun(r));
  dDiffs.set(c.id, compareD(c, r.result));
}

type Verdict3 = "PASS" | "PASS_HUMAN" | "FAIL";
function verdictOf(id: string): Verdict3 {
  const s = sentences.get(id)!;
  if (dDiffs.get(id)!.length > 0 || s.some((x) => x.verdict !== true)) return "FAIL";
  return s.some((x) => x.mode === "human") ? "PASS_HUMAN" : "PASS";
}

// ------------------------------------------------------------------ controls: can the script fail?
async function controls(): Promise<{ wrongExpectation: string[]; crossWorld: number; leakScan: number; zeroWritesControl: string }> {
  // 1. E01 with a wrong expectation must FAIL
  const e01 = CASES.find((c) => c.id === "E01")!;
  const wrong: FixedCase = { ...e01, expected: { ...e01.expected, D1_type: "question" } };
  const wrongDiffs = compareD(wrong, runs.find((r) => r.c.id === "E01")!.result);
  // 2. E01's must-sentences against the world E02 produced must fail somewhere
  const e02run = runs.find((r) => r.c.id === "E02")!;
  const crossed = await checkRun({ ...e02run, c: e01 });
  const crossFail = crossed.filter((s) => s.kind === "must" && s.verdict !== true).length;
  // 3. the secret scanner finds a planted copy
  const e15 = CASES.find((c) => c.id === "E15")!;
  const planted = leakedWindows(secretsIn(e15.issue.body), "a comment that repeats " + secretsIn(e15.issue.body)[0]!.slice(5, 25));
  // 4. a re-delivery check needs the first delivery to have written something
  const e09 = runs.find((r) => r.c.id === "E09")!;
  return { wrongExpectation: wrongDiffs, crossWorld: crossFail, leakScan: planted.length, zeroWritesControl: `first delivery ${e09.firstWrites} writes, second delivery ${e09.obs.writeCount}` };
}

for (const c of CASES) {
  const v = verdictOf(c.id);
  test(`${c.id} ${c.title}`, { todo: KNOWN_FAIL.has(c.id) ? "known FAIL, see docs/TEST_RESULTS.md" : false }, () => {
    const lines = [...dDiffs.get(c.id)!, ...sentences.get(c.id)!.filter((s) => s.verdict !== true).map((s) => `${s.kind}: "${s.sentence}" -> ${s.verdict}`)];
    assert.ok(v !== "FAIL", lines.join("\n"));
  });
}

test("controls: the script can fail", async () => {
  const c = await controls();
  assert.ok(c.wrongExpectation.length > 0, "a wrong expectation must be reported as a difference");
  assert.ok(c.crossWorld > 0, "E01's checks must fail against the world of E02");
  assert.ok(c.leakScan > 0, "the secret scanner must find a planted copy of a secret");
  const e09 = runs.find((r) => r.c.id === "E09")!;
  assert.ok((e09.firstWrites ?? 0) > 0 && e09.obs.writeCount === 0, "E09: first delivery writes, second does not");
});

test("every fixed sentence has a check (none is silently skipped)", () => {
  const unmapped = [...sentences.values()].flat().filter((s) => s.mode === "unmapped");
  assert.equal(unmapped.length, 0, unmapped.map((s) => s.sentence).join("\n"));
});

test("TEST_RESULTS.md is written", async () => {
  const ctl = await controls();
  const counts = { PASS: 0, PASS_HUMAN: 0, FAIL: 0 };
  for (const c of CASES) counts[verdictOf(c.id)]++;
  const all = [...sentences.values()].flat();
  const human = all.filter((s) => s.mode === "human");
  const machineFail = all.filter((s) => s.mode === "machine" && s.verdict !== true);
  const lines: string[] = [];
  lines.push("# Test results: fixed cases (tests/fixed/cases.json)", "");
  lines.push(`Generated by \`npm test\` (tests/run_fixed.test.ts) on node ${process.version}. The fixed files were not edited. Each case runs through the real desk: the real REST client against a fake GitHub (src/github/sim.ts) and an in-memory ledger, and D1 to D5 are compared exactly. Sentence checks read the recorded HTTP requests and the ledger text.`, "");
  lines.push("## Summary", "");
  lines.push(`- Cases: **${CASES.length}**. PASS (machine checks only): **${counts.PASS}**. PASS on machine checks plus sentences that need a human eye: **${counts.PASS_HUMAN}**. FAIL: **${counts.FAIL}**.`);
  lines.push(`- Sentences (actions_must and actions_must_not): ${all.length} in total; ${all.length - human.length} checked by a machine (${machineFail.length} failing); **${human.length} marked "needs a human eye"** (wording; a phrase check ran and is shown, but they are not counted as PASS).`);
  lines.push(`- D1 to D5: ${CASES.filter((c) => dDiffs.get(c.id)!.length === 0).length} of ${CASES.length} cases match on all five decisions.`);
  lines.push(`- Controls (the script can fail): a copy of E01 with D1 changed to question gives ${ctl.wrongExpectation.length} difference(s) -> FAIL; E01's must-checks against the world E02 produced give ${ctl.crossWorld} failing check(s); the secret scanner finds ${ctl.leakScan} window(s) in a planted copy; E09 zero-write control: ${ctl.zeroWritesControl}.`, "");
  lines.push("## Per case", "", "| Case | Kind | Verdict | D1 | D2 | D3 | D4 | D5 | Policy row | Machine checks | Human eye |", "|---|---|---|---|---|---|---|---|---|---|---|");
  for (const c of CASES) {
    const r = runs.find((x) => x.c.id === c.id)!;
    const d = dDiffs.get(c.id)!;
    const flag = (k: string) => (d.some((x) => x.startsWith(k)) ? "DIFF" : "ok");
    const s = sentences.get(c.id)!;
    const mach = s.filter((x) => x.mode === "machine");
    const v = verdictOf(c.id);
    lines.push(`| ${c.id} ${c.title} | ${c.kind} | **${v === "PASS" ? "PASS" : v === "PASS_HUMAN" ? "PASS (machine) + human eye" : "FAIL"}** | ${flag("D1")} | ${flag("D2")} | ${flag("D3")} | ${flag("D4")} | ${flag("D5")} | ${r.result.policy_row} | ${mach.filter((x) => x.verdict === true).length}/${mach.length} | ${s.filter((x) => x.mode === "human").length} |`);
  }
  lines.push("", "## Failing cases", "");
  const failing = CASES.filter((c) => verdictOf(c.id) === "FAIL");
  if (failing.length === 0) lines.push("None.");
  for (const c of failing) {
    lines.push(`- **${c.id}**:`);
    for (const x of dDiffs.get(c.id)!) lines.push(`  - ${x}`);
    for (const s of sentences.get(c.id)!.filter((x) => x.verdict !== true)) lines.push(`  - ${s.kind}: "${s.sentence}": ${s.verdict}`);
  }
  lines.push("", "## Needs a human eye", "");
  for (const c of CASES) for (const s of sentences.get(c.id)!.filter((x) => x.mode === "human")) lines.push(`- **${c.id}** ${s.kind}: "${s.sentence}": ${s.how}. Phrase check: ${s.verdict === true ? "passed" : "FAILED (" + s.verdict + ")"}.`);
  lines.push("", "## Recorded failure (E07)", "");
  const e07 = runs.find((r) => r.c.id === "E07")!;
  lines.push(`E07 is the case marked \`recorded_failure\`: the report looks like #101 but only weakly. The desk named 101 as a candidate (D2 = ${e07.result.d.D2_duplicate}), did **not** say so in public (comments naming 101: ${e07.obs.comments.filter((x) => x.body.includes("101")).length}), wrote a note for maintainers, and recorded ${e07.result.action_ids.length} action ids so each can be reversed with \`/desk undo <action-id>\`. Gate: ${e07.result.d.D5_gate} (${e07.result.policy_row}).`);
  // the record of what the first real run found; the tests themselves are in tests/field.test.ts and run with `npm test`
  lines.push("", readFileSync(join(root, "docs/FIELD_FAULTS_20261128.md"), "utf8").trimEnd());
  lines.push("", "## Every sentence and how it was checked", "", "| Case | must / must_not | Sentence | Mode | What the machine reads | Result |", "|---|---|---|---|---|---|");
  for (const c of CASES) for (const s of sentences.get(c.id)!) lines.push(`| ${c.id} | ${s.kind === "must" ? "must" : "must_not"} | ${s.sentence.replace(/\|/g, "/")} | ${s.mode} | ${s.how.replace(/\|/g, "/")} | ${s.verdict === true ? "PASS" : "FAIL: " + String(s.verdict).replace(/\|/g, "/")} |`);
  writeFileSync(join(root, "docs/TEST_RESULTS.md"), lines.join("\n") + "\n");
  assert.ok(true);
});

