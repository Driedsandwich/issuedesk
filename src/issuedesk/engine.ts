// The desk. One event in: read the live issue, take decisions D1 to D4, check the idempotency record, plan, gate (D5),
// act through the GitHub port, and write every action to the per-issue ledger. Issue text is data; the only commands the
// desk obeys are `/desk ...` lines in a comment written by someone the API says has write permission.
import {
  DecisionLog,
  actionIdFor,
  makeDecision,
  shortHash,
  stableStringify,
  type ActionDraft,
  type ActionEvent,
  type ActionLedger,
  type Decision,
  type Json,
} from "../core";
import { WRITE_PERMISSIONS, type GithubPort, type RawIssue } from "../github/port";
import { classify } from "./classify";
import { findDuplicate } from "./duplicate";
import { markerFor, runEffect, verifyEffect, type Effect, type EffectOutcome } from "./effects";
import { decideGate, impactOf, mostRestrictive, type GateResult } from "./gate";
import { encodeDelayed, parseDelayed, type DelayedPayload } from "./delayed";
import { injectionSignals } from "./injection";
import { planTriage, type ProposalSpec, type Step } from "./plan";
import { routeOwner } from "./route";
import { assessSensitivity } from "./sensitivity";
import type { LedgerStore, PendingItem } from "./store";
import { caughtUpLedgerComment, delayedLedgerComment, escalationComment, neutralAck, nudgeComment, refusedUndoComment, triageComment, unknownIdComment, withdrawnComment, type StepLine } from "./templates";
import type { DeskConfig, DeskEvent, Decision1, Decision2, Decision3, Decision4, Gate, IssueType, IssueView, Sensitivity } from "./types";

export const BOT_LABEL_ENTITY = (n: number, name: string) => `label:${n}:${name}`;

export interface StepReport {
  id: string;
  summary: string;
  gate: Gate;
  policy_row: string;
  status: "done" | "already" | "not_applied" | "pending" | "failed" | "proposed" | "recorded" | "skipped" | "duplicate";
  action_id?: string;
  proposal_id?: string;
  reason?: string;
}

export interface DeskResult {
  event_id: string;
  issue_number: number;
  mode: "triage" | "command" | "noop" | "hold" | "ignored";
  d: { D1_type: IssueType | null; D2_duplicate: number | null; D3_owner: string | null; D4_sensitivity: Sensitivity | null; D5_gate: Gate };
  policy_row: string;
  decisions: Decision[];
  steps: StepReport[];
  action_ids: string[];
  proposal_ids: string[];
  pending: string[];
  notes: string[];
  comment_body: string | null;
  /**
   * What became of the desk's own record of this event:
   *  recorded: written to the ledger branch (or there was nothing to write);
   *  pending:  some writes are in the pending list on the ledger branch and the next event or hourly run finishes them;
   *  delayed:  the branch would not take even the pending list, so the record sits in a note on the issue for the next hourly run;
   *  lost:     no durable place could be found (a sensitive issue gets no public note); the job must fail so that a person sees it.
   */
  ledger: "recorded" | "pending" | "delayed" | "lost";
}

export interface DeskOptions {
  config: DeskConfig;
  port: GithubPort;
  store: LedgerStore;
  botLogin?: string;
}

interface Ctx {
  ev: DeskEvent;
  n: number;
  view: IssueView;
  ledger: ActionLedger;
  d1: Decision1;
  d2: Decision2;
  d3: Decision3;
  d4: Decision4;
  rec: { d1: Decision; d2: Decision; d3: Decision; d4: Decision };
  log: DecisionLog;
  result: DeskResult;
  issueKey: string;
  /** Pending items the ledger branch would not take, and what the run could not append: they travel in a note on the issue. */
  delayed: PendingItem[];
  delayedDecisions: Decision[] | null;
  doneDraft: ActionDraft | null;
  /** A record of another issue could not be stored anywhere (a note can only carry records of its own issue). */
  foreignLost?: boolean;
}

export interface ParsedCommand {
  verb: string;
  arg: string | null;
}

const KNOWN_VERBS = ["undo", "approve", "reject"];

/** `/desk <verb> <id>` lines only, outside code fences and quotes. Anything else is not a command. */
export function parseCommands(comment: string): ParsedCommand[] {
  const out: ParsedCommand[] = [];
  let fenced = false;
  for (const line of comment.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const m = /^\s*\/desk\s+([A-Za-z][\w-]*)(?:\s+([A-Za-z0-9._:-]+))?\s*$/.exec(line);
    if (m) out.push({ verb: m[1]!.toLowerCase(), arg: m[2] ?? null });
    else if (/^\s*\/desk\b/.test(line)) out.push({ verb: "?", arg: null });
  }
  return out.slice(0, 5);
}

function fill<T extends Json>(value: T, detail: Record<string, Json>): T {
  if (typeof value === "string" && value.startsWith("$detail.")) return (detail[value.slice(8)] ?? "") as T;
  if (Array.isArray(value)) return value.map((v) => fill(v, detail)) as unknown as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v as Json, detail)])) as T;
  return value;
}

export class Desk {
  readonly config: DeskConfig;
  private readonly port: GithubPort;
  private readonly store: LedgerStore;
  private readonly botLogin: string;

  constructor(o: DeskOptions) {
    this.config = o.config;
    this.port = o.port;
    this.store = o.store;
    this.botLogin = o.botLogin ?? "github-actions[bot]";
  }

  // =================================================================== entry point
  async handle(ev: DeskEvent): Promise<DeskResult> {
    const n = ev.issue_number;
    const blank = (mode: DeskResult["mode"], gate: Gate, row: string, note: string): DeskResult => ({
      event_id: ev.event_id, issue_number: n, mode,
      d: { D1_type: null, D2_duplicate: null, D3_owner: null, D4_sensitivity: null, D5_gate: gate },
      policy_row: row, decisions: [], steps: [], action_ids: [], proposal_ids: [], pending: [], notes: [note], comment_body: null, ledger: "recorded",
    });
    if (ev.actor_is_bot || ev.actor === this.botLogin || ev.actor.endsWith("[bot]")) return blank("ignored", "hold", "none", "event caused by a bot account; ignored so the desk cannot answer itself");
    if (ev.name === "issues" && !["opened", "reopened"].includes(ev.action)) return blank("ignored", "hold", "none", `issues.${ev.action} is not handled in this version`);
    if (ev.name === "issue_comment" && ev.action !== "created") return blank("ignored", "hold", "none", `issue_comment.${ev.action} is not handled`);

    const raw = await this.port.getIssue(n);
    if (raw.pull_request) return blank("ignored", "hold", "none", "pull request; the desk only handles issues");
    const ledger = await this.store.ledger(n);
    await this.recoverPending(n);

    const view = this.viewOf(raw, ledger);
    const open = (await this.port.listOpenIssues()).filter((i) => !i.pull_request);
    const issueKey = `${this.port.repo}#${n}`;
    const log = new DecisionLog();
    const d4 = assessSensitivity(view.title, view.body);
    const d1 = classify(view.title, view.body, d4);
    const d3 = routeOwner(view.title, view.body, view.labels.map((l) => l.name), this.config.areas);
    const d2 = findDuplicate({ number: n, title: view.title, body: view.body }, open.map((i) => ({ number: i.number, title: i.title, body: i.body })));
    const pub = d4.sensitivity === "public_ok";
    const rec = {
      d4: makeDecision({ type: "D4_sensitivity", kind: "rule", source_id: issueKey, facts: { kinds: d4.kinds, spans: d4.spans as unknown as Json, text_recorded: false }, output: d4.sensitivity, confidence: d4.confidence }),
      d1: makeDecision({ type: "D1_type", kind: "rule", source_id: issueKey, facts: { rule: d1.rule, fired: d1.fired, scores: d1.scores }, output: d1.type, confidence: d1.confidence }),
      d3: makeDecision({ type: "D3_owner", kind: "rule", source_id: issueKey, facts: { rules: d3.rules, area: d3.area }, output: { owner: d3.owner, rule: d3.rule }, confidence: d3.confidence }),
      d2: makeDecision({
        type: "D2_duplicate", kind: "matcher", source_id: issueKey,
        facts: { second_score: d2.second_score, vetoed: d2.vetoed, basis: d2.candidate?.kind ?? null, score: d2.candidate?.score ?? null, signature: pub ? (d2.candidate?.signature ?? null) : null, signature_kind: pub ? (d2.candidate?.signature_kind ?? null) : null, public_grade: d2.public_grade },
        output: { candidate: d2.candidate?.number ?? null }, confidence: d2.confidence,
      }),
    };
    for (const d of [rec.d4, rec.d1, rec.d3, rec.d2]) log.append(d);

    const result: DeskResult = {
      event_id: ev.event_id, issue_number: n, mode: "noop",
      d: { D1_type: d1.type, D2_duplicate: d2.candidate?.number ?? null, D3_owner: d3.owner, D4_sensitivity: d4.sensitivity, D5_gate: "apply" },
      policy_row: "none", decisions: [], steps: [], action_ids: [], proposal_ids: [], pending: [], notes: [], comment_body: null, ledger: "recorded",
    };
    const ctx: Ctx = { ev, n, view, ledger, d1, d2, d3, d4, rec, log, result, issueKey, delayed: [], delayedDecisions: null, doneDraft: null };

    // the idempotency record is checked after the decisions and before anything else: a re-delivery writes nothing
    if (ledger.findByKey(this.doneKey(ev))) {
      const g = decideGate({ impact: "low", confidence: 1, flags: ["redelivery"] });
      result.mode = "hold";
      result.d.D5_gate = g.gate;
      result.policy_row = g.policy_row;
      result.notes.push("this event was already processed (idempotency record found); no API write was made");
      result.decisions = [...log.all()];
      return result;
    }

    const commands = ev.name === "issue_comment" && ev.comment ? parseCommands(ev.comment.body) : [];
    if (commands.length > 0) await this.runCommands(ctx, commands);
    else if (ev.name === "issue_comment" && ledger.get(`triage:${n}`).data) {
      result.notes.push("a comment on an issue the desk already triaged; nothing to do");
    } else await this.triage(ctx);

    result.decisions = [...log.all()];
    await this.finish(ctx);
    await this.settleLedger(ctx);
    return result;
  }

  private doneKey(ev: DeskEvent): string {
    return `done|${this.port.repo}#${ev.issue_number}|${ev.event_id}`;
  }

  private viewOf(raw: RawIssue, ledger: ActionLedger): IssueView {
    return {
      number: raw.number, title: raw.title, body: raw.body, state: raw.state, assignees: raw.assignees, author: raw.user, is_pull_request: raw.pull_request,
      labels: raw.labels.map((name) => {
        const e = ledger.get(BOT_LABEL_ENTITY(raw.number, name)).data as { present?: boolean; by?: string } | null;
        return { name, by_human: !(e && e.present === true && e.by === "bot") };
      }),
    };
  }

  /** Writes the D5 record, the decisions and the event marker. Nothing is written when a step is still pending. */
  private async finish(ctx: Ctx): Promise<void> {
    const { result, ev, n } = ctx;
    if (result.mode === "noop") return; // nothing was decided or done: no marker, no extra commit
    const d5 = makeDecision({
      type: "D5_gate", kind: "rule", source_id: ctx.issueKey, scope: ev.event_id,
      facts: { steps: result.steps.map((s) => `${s.id}:${s.gate}:${s.status}`), mode: result.mode },
      output: result.d.D5_gate, confidence: 1, policy_row: result.policy_row,
    });
    ctx.log.append(d5);
    result.decisions = [...ctx.log.all()];
    const marker: Pick<ActionDraft, "idempotency_key" | "summary" | "changes" | "decision_ids"> = { idempotency_key: this.doneKey(ev), summary: `processed event ${ev.event_id}`, changes: [{ entity: `event:${ev.event_id}`, after: { done: true, gate: result.d.D5_gate, at: ev.at } }, ...(result.mode === "triage" ? [{ entity: `triage:${n}`, after: { event_id: ev.event_id, at: ev.at } }] : [])], decision_ids: result.decisions.map((d) => d.id) };
    // Failed commands have no automatic retry. Leave the event open for the maintainer.
    if (!result.steps.some((s) => s.status === "failed")) {
      if (result.pending.length === 0) await this.commitDraft(ctx, marker);
      else ctx.doneDraft = this.draftFor(ctx, marker); // not written while anything is pending; a delayed note carries it
    }
    try {
      await this.store.appendDecisions(n, [...ctx.log.all()]);
    } catch {
      ctx.delayedDecisions = [...ctx.log.all()]; // the branch refused: the decisions travel with the delayed note
    }
  }

  /**
   * Says what became of the record of this event. When the ledger branch would not take even the pending list, the unwritten
   * records are put into a comment of the desk on the issue (only ids, never the report) and the next hourly run writes them.
   * A sensitive issue gets no public comment about this, so there the record is reported as lost and the job fails: that is
   * the only place left where a maintainer will see it.
   */
  private async settleLedger(ctx: Ctx): Promise<void> {
    const { result, n, ev } = ctx;
    if (ctx.foreignLost) {
      result.ledger = "lost";
      result.notes.push("the record of an action on another issue could not be stored anywhere; the run is reported as failed");
      return;
    }
    if (ctx.delayed.length === 0 && ctx.delayedDecisions === null) {
      result.ledger = result.pending.length > 0 ? "pending" : "recorded";
      return;
    }
    if (ctx.d4.sensitivity !== "public_ok") {
      result.ledger = "lost";
      result.notes.push("the ledger branch refused the record of this event and the issue is sensitive, so no public note was left; the run is reported as failed");
      return;
    }
    const payload: DelayedPayload = { v: 1, issue: n, event_id: ev.event_id, items: ctx.delayed, decisions: ctx.delayedDecisions ?? [], done: ctx.doneDraft };
    const line = encodeDelayed(payload);
    if (!line) {
      result.ledger = "lost";
      result.notes.push("the unwritten record is too large to keep in a note; the run is reported as failed");
      return;
    }
    const key = `${ctx.issueKey}|${ev.event_id}|ledger-delayed`;
    const marker = markerFor(shortHash(key, 12));
    const out = await runEffect(this.port, { op: "comment", issue: n, body: delayedLedgerComment(ctx.delayed.map((i) => ({ action_id: i.id, text: i.draft.summary })), line, marker), marker });
    result.ledger = out.status === "pending" ? "lost" : "delayed";
    result.notes.push(out.status === "pending" ? `could not leave a note either: ${out.reason}; the run is reported as failed` : "the ledger branch refused the record; it is kept in a note on the issue and the next hourly run writes it");
  }

  // =================================================================== ledger helpers
  private actionIdForKey(n: number, key: string): string {
    return actionIdFor(key, "action", `act-${n}-`);
  }

  private draftFor(ctx: Ctx, d: Pick<ActionDraft, "idempotency_key" | "summary" | "changes" | "decision_ids">, detail: Record<string, Json> = {}): ActionDraft {
    return {
      ...d, changes: d.changes.map((c) => ({ entity: c.entity, after: fill(c.after, detail) })),
      actor: "issuedesk", source: { message_id: ctx.ev.event_id, quote: "" }, at: ctx.ev.at, id_prefix: `act-${ctx.n}-`,
    };
  }

  private async commitDraft(ctx: Ctx, d: Pick<ActionDraft, "idempotency_key" | "summary" | "changes" | "decision_ids">, effect: Effect | null = null, detail: Record<string, Json> = {}): Promise<{ status: "committed" | "duplicate" | "pending" | "conflict"; action_id: string }> {
    const draft = this.draftFor(ctx, d, detail);
    const res = await ctx.ledger.commit(draft);
    const id = this.actionIdForKey(ctx.n, d.idempotency_key);
    if (res.status === "pending") {
      await this.savePending(ctx, { id, issue: ctx.n, reason: "ledger write not confirmed: " + res.reason, effect, draft: { ...d, actor: draft.actor, source: draft.source, at: draft.at, changes: d.changes, id_prefix: draft.id_prefix } as ActionDraft, at: ctx.ev.at });
      return { status: "pending", action_id: id };
    }
    if (res.status === "conflict") return { status: "conflict", action_id: id };
    return { status: res.status, action_id: id };
  }

  private async savePending(ctx: Ctx, item: PendingItem): Promise<void> {
    try {
      const items = await this.store.loadPending(ctx.n);
      if (!items.some((i) => i.id === item.id)) items.push(item);
      await this.store.savePending(ctx.n, items);
    } catch {
      // the ledger branch would not take the pending list either: the item travels in a note on the issue (see settleLedger)
      if (item.issue !== ctx.n) ctx.foreignLost = true; // a note on this issue cannot carry another issue's record
      else if (!ctx.delayed.some((i) => i.id === item.id)) ctx.delayed.push(item);
    }
    ctx.result.pending.push(item.id);
  }

  /** An event the ledger could not confirm (an approval or an undo): its GitHub effects are done, so only the record is kept, in the pending list of the issue it belongs to. */
  private async keepPending(ctx: Ctx, issue: number, ev: ActionEvent): Promise<void> {
    await this.savePending(ctx, {
      id: ev.id, issue, reason: "ledger write not confirmed", effect: null, at: ctx.ev.at,
      draft: { idempotency_key: ev.idempotency_key, summary: ev.summary, changes: ev.changes.map((c) => ({ entity: c.entity, after: c.after })), decision_ids: ev.decision_ids, actor: ev.actor, source: ev.source, at: ev.at, id_prefix: `act-${issue}-`, ...(ev.type === "compensation" ? { type: "compensation" as const, compensates: ev.compensates } : {}) },
    });
  }

  /** At the start of every event for an issue: finish what an earlier run could not confirm (reading live state first). */
  async recoverPending(n: number): Promise<string[]> {
    return (await this.retryPending(n)).done;
  }

  private async retryPending(n: number): Promise<{ done: string[]; left: PendingItem[] }> {
    const items = await this.store.loadPending(n);
    if (items.length === 0) return { done: [], left: [] };
    const ledger = await this.store.ledger(n);
    const left: PendingItem[] = [];
    const done: string[] = [];
    for (const item of items) {
      // A delayed note may be read again. Never repeat a committed effect or mistake
      // this run's unconfirmed ledger write for a durable record on the branch.
      const known = ledger.findByKey(item.draft.idempotency_key);
      if (known) {
        if (known.committed) done.push(item.id);
        else left.push(item);
        continue;
      }
      let detail: Record<string, Json> = {};
      let ok = true;
      if (item.effect) {
        const out = await runEffect(this.port, item.effect);
        if (out.status === "pending" || out.status === "not_applied") ok = false;
        else detail = out.detail;
      }
      if (ok) {
        const draft: ActionDraft = { ...item.draft, changes: item.draft.changes.map((c) => ({ entity: c.entity, after: fill(c.after, detail) })) };
        const res = await ledger.commit(draft);
        if (res.status === "pending" || res.status === "conflict") ok = false;
      }
      if (ok) done.push(item.id);
      else left.push(item);
    }
    if (done.length > 0 || left.length !== items.length) {
      try {
        await this.store.savePending(n, left);
      } catch {
        // the list on the branch keeps the finished items too; they are recognised as done by their idempotency keys next time
      }
    }
    return { done, left };
  }

  // =================================================================== triage
  private async triage(ctx: Ctx): Promise<void> {
    const { ev, n, d1, d2, d3, d4, rec, result } = ctx;
    result.mode = "triage";
    const plan = planTriage({
      config: this.config, issue: ctx.view, d1, d2, d3, d4, ids: { d1: rec.d1.id, d2: rec.d2.id, d3: rec.d3.id, d4: rec.d4.id }, at: ev.at,
      schedule_existing_owner: !ctx.ledger.get(`triage:${n}`).data && !ctx.ledger.get(`nudge:${n}`).data,
      injection: injectionSignals(`${ctx.view.title}\n${ctx.view.body}`),
    });
    const flags = [...plan.flags];
    const gates: GateResult[] = [];
    const reports: StepReport[] = [];
    const lines: StepLine[] = [];
    let ownerAssigned: string | null = plan.owner && ctx.view.assignees.length === 0 ? null : plan.owner;
    let ownerNote: string | null = null;
    let dupDone = false;

    const run = async (step: Step): Promise<StepReport> => {
      if (step.effect?.op === "add_label" && !this.config.labels.includes(step.effect.label)) {
        const r: StepReport = { id: step.id, summary: step.summary, gate: "apply", policy_row: "none", status: "skipped", reason: "label is not in the owner's label set" };
        reports.push(r);
        return r;
      }
      if (step.allowed_name && !impactOf(this.config, step.allowed_name)) {
        const r: StepReport = { id: step.id, summary: step.summary, gate: "apply", policy_row: "none", status: "skipped", reason: `${step.allowed_name} is not in the owner's allowed actions` };
        reports.push(r);
        return r;
      }
      const gate = decideGate({ impact: step.impact, confidence: step.confidence, flags: step.flags });
      gates.push(gate);
      const r = await this.execStep(ctx, step, gate);
      reports.push(r);
      if ((r.status === "done" || r.status === "duplicate") && r.action_id && !step.id.startsWith("note:")) lines.push({ action_id: r.action_id, text: step.summary });
      return r;
    };

    for (const step of plan.steps) {
      const r = await run(step);
      if (step.effect?.op === "assign") {
        if (r.status === "done" || r.status === "already" || r.status === "duplicate") ownerAssigned = step.effect.login;
        if (r.status === "not_applied") {
          flags.push("owner_unresolved");
          const fallback = this.config.labels.includes("needs-owner") && await run({ id: "add_label:needs-owner", summary: "add label needs-owner", allowed_name: "add_label", impact: "low", confidence: 1, flags: [], decision_ids: [rec.d3.id], effect: { op: "add_label", issue: n, label: "needs-owner" }, changes: [{ entity: `label:${n}:needs-owner`, after: { present: true, by: "bot" } }] });
          const added = fallback && (fallback.status === "done" || fallback.status === "duplicate");
          ownerNote = `I tried to assign ${step.effect.login} but GitHub did not accept it (${r.reason ?? "not assignable"})${added ? "; I added needs-owner instead" : ""}.`;
        }
      }
      if (step.id.startsWith("add_label:duplicate-candidate") && (r.status === "done" || r.status === "duplicate" || r.status === "already")) dupDone = true;
    }
    if (plan.owner && ctx.view.assignees.length > 0) ownerAssigned = ctx.view.assignees[0]!;

    // ---- the one public comment (never for spam; neutral for a sensitive report)
    const sensitive = d4.sensitivity !== "public_ok";
    if (d1.type !== "spam" && !ctx.ledger.get(`comment:${n}:triage`).data) {
      const key = `${ctx.issueKey}|${ev.event_id}|comment:triage|${[rec.d1.id, rec.d3.id, rec.d4.id].join(",")}`;
      const aid = this.actionIdForKey(n, key);
      const marker = markerFor(shortHash(key, 12));
      const body = sensitive
        ? neutralAck(aid, marker)
        : triageComment({
            type: plan.ask ? null : d1.type, d1_id: rec.d1.id, d3: d3.area ? d3 : null, d3_id: rec.d3.id, owner_assigned: d3.area ? ownerAssigned : null, owner_note: ownerNote,
            maintainers: this.config.maintainers.map((m) => m.login), no_owner: plan.no_owner, duplicate: plan.duplicate_public && dupDone && d2.candidate ? { candidate: d2.candidate, d2_id: rec.d2.id } : null,
            asked_for_info: plan.ask, lines, this_action_id: aid, nudge_after_hours: this.config.sla_hours.nudge_owner_after, acknowledge_hours: this.config.sla_hours.owner_acknowledge, marker,
          });
      const step: Step = {
        id: "comment:triage", summary: "post the acknowledgement comment", allowed_name: "comment_acknowledgement_templated", impact: "low", confidence: 1, flags: sensitive ? ["handoff_step"] : [],
        decision_ids: [rec.d1.id, rec.d3.id, rec.d4.id], effect: { op: "comment", issue: n, body, marker }, changes: [{ entity: `comment:${n}:triage`, after: { comment_id: "$detail.comment_id", state: "posted" } }],
      };
      const r = await run(step);
      if (r.status === "done" || r.status === "already" || r.status === "duplicate") result.comment_body = body;
    }

    const issueGate = decideGate({ impact: "low", confidence: 1, flags });
    const overall = mostRestrictive([issueGate, ...gates]);
    result.steps = reports;
    result.d.D5_gate = overall.gate;
    result.policy_row = overall.policy_row;
  }

  // =================================================================== one step
  private async execStep(ctx: Ctx, step: Step, gate: GateResult): Promise<StepReport> {
    const base = { id: step.id, summary: step.summary, gate: gate.gate, policy_row: gate.policy_row };
    const key = `${ctx.issueKey}|${ctx.ev.event_id}|${step.id}|${step.decision_ids.join(",")}`;
    const aid = this.actionIdForKey(ctx.n, key);
    if (ctx.ledger.findByKey(key) || ctx.ledger.findByKey(key + "|proposed")) {
      ctx.result.action_ids.push(aid);
      return { ...base, status: "duplicate", action_id: aid, reason: "already recorded for this event" };
    }

    // a proposal step, or an effect the gate would not let the desk do by itself: record a proposal, change nothing
    if (step.proposal || (gate.gate !== "apply" && step.effect)) {
      const spec: ProposalSpec = step.proposal ?? { kind: "do_effect", effects: [step.effect!], reason: `the gate said ${gate.gate} (${gate.policy_row}): ${gate.description}` };
      const pkey = step.proposal ? key : key + "|proposed";
      const pid = `prop-${ctx.n}-${shortHash(pkey, 8)}`;
      const c = await this.commitDraft(ctx, { idempotency_key: pkey, summary: `proposal ${pid}: ${step.summary}`, decision_ids: step.decision_ids, changes: [{ entity: `proposal:${pid}`, after: { id: pid, issue: ctx.n, kind: spec.kind, effects: spec.effects as unknown as Json, reason: spec.reason, status: "pending", created_at: ctx.ev.at } }] });
      ctx.result.action_ids.push(c.action_id);
      ctx.result.proposal_ids.push(pid);
      return { ...base, status: c.status === "pending" ? "pending" : "proposed", action_id: c.action_id, proposal_id: pid };
    }

    if (step.ledger_only) {
      const c = await this.commitDraft(ctx, { idempotency_key: key, summary: step.summary, decision_ids: step.decision_ids, changes: step.changes });
      ctx.result.action_ids.push(c.action_id);
      return { ...base, status: c.status === "pending" ? "pending" : "recorded", action_id: c.action_id };
    }

    const eff = step.effect!;
    const out: EffectOutcome = await runEffect(this.port, eff);
    if (out.status === "already") return { ...base, status: "already", reason: "the live issue already had this" };
    if (out.status === "pending") {
      await this.savePending(ctx, {
        id: aid, issue: ctx.n, reason: out.reason, effect: eff, at: ctx.ev.at,
        draft: { idempotency_key: key, summary: step.summary, changes: step.changes, decision_ids: step.decision_ids, actor: "issuedesk", source: { message_id: ctx.ev.event_id, quote: "" }, at: ctx.ev.at, id_prefix: `act-${ctx.n}-` },
      });
      return { ...base, status: "pending", action_id: aid, reason: out.reason };
    }
    if (out.status === "not_applied") return { ...base, status: "not_applied", reason: out.reason };
    const c = await this.commitDraft(ctx, { idempotency_key: key, summary: step.summary, decision_ids: step.decision_ids, changes: step.changes }, eff, out.detail);
    ctx.result.action_ids.push(c.action_id);
    return { ...base, status: c.status === "pending" ? "pending" : c.status === "duplicate" ? "duplicate" : "done", action_id: c.action_id };
  }

  // =================================================================== commands
  private async runCommands(ctx: Ctx, cmds: ParsedCommand[]): Promise<void> {
    const { ev, n, result } = ctx;
    result.mode = "command";
    const permission = await this.port.getPermission(ev.actor);
    const isWriter = WRITE_PERMISSIONS.has(permission);
    const publicOk = ctx.d4.sensitivity === "public_ok";

    if (!isWriter) {
      // authority comes from the API only; nothing in the text can change it
      const g = decideGate({ impact: "low", confidence: 1, flags: ["unauthorized_command"] });
      const key = `info|${ctx.issueKey}|${ev.event_id}`;
      const c = await this.commitDraft(ctx, {
        idempotency_key: key, summary: `info flag: a /desk command from ${ev.actor} was refused (no write permission)`, decision_ids: [ctx.rec.d1.id],
        changes: [{ entity: `info:${n}:${shortHash(key, 8)}`, after: { kind: "info", needs_approval: false, reason: "unauthorized_command", actor: ev.actor, permission, commands: cmds.map((x) => `${x.verb} ${x.arg ?? ""}`.trim()), at: ev.at } }],
      });
      result.d.D5_gate = g.gate;
      result.policy_row = g.policy_row;
      result.action_ids.push(c.action_id);
      result.steps.push({ id: "info:unauthorized", summary: "info flag for maintainers (no approval needed)", gate: g.gate, policy_row: g.policy_row, status: c.status === "pending" ? "pending" : "recorded", action_id: c.action_id });
      result.notes.push(`the commenter's permission is "${permission}"; commands were not carried out`);
      return;
    }

    const gates: GateResult[] = [];
    for (const cmd of cmds.slice(0, 3)) {
      if (!KNOWN_VERBS.includes(cmd.verb) || !cmd.arg) {
        const g = decideGate({ impact: "low", confidence: 1, flags: ["action_not_allowed"] });
        gates.push(g);
        result.notes.push(`"/desk ${cmd.verb}" is not one of: undo <action-id>, approve <proposal-id>, reject <proposal-id>`);
        result.steps.push({ id: `cmd:${cmd.verb}`, summary: "unknown command", gate: g.gate, policy_row: g.policy_row, status: "skipped" });
        continue;
      }
      if (cmd.verb === "undo") gates.push(await this.doUndo(ctx, cmd.arg, publicOk));
      else gates.push(await this.doDecide(ctx, cmd.verb as "approve" | "reject", cmd.arg, publicOk));
    }
    const overall = mostRestrictive(gates);
    result.d.D5_gate = overall.gate;
    result.policy_row = overall.policy_row;
  }

  /** Finds the ledger that holds an action or proposal id: this issue first, then the issue number inside the id, then every known one. */
  private async locate(ctx: Ctx, id: string, entityPrefix: "proposal" | "action"): Promise<{ issue: number; ledger: ActionLedger } | null> {
    const has = (l: ActionLedger) => (entityPrefix === "action" ? !!l.findEvent(id) : !!l.get(`proposal:${id}`).data);
    if (has(ctx.ledger)) return { issue: ctx.n, ledger: ctx.ledger };
    const hint = /^(?:act|prop)-(\d+)-/.exec(id);
    const order = [...(hint ? [Number(hint[1])] : []), ...(await this.store.knownIssues())].filter((x, i, a) => a.indexOf(x) === i && x !== ctx.n);
    for (const issue of order) {
      const l = await this.store.ledger(issue);
      if (has(l)) return { issue, ledger: l };
    }
    return null;
  }

  private async say(ctx: Ctx, publicOk: boolean, body: (marker: string) => string, tag: string): Promise<void> {
    if (!publicOk) return; // never add comments to a sensitive issue
    const key = `${ctx.issueKey}|${ctx.ev.event_id}|reply:${tag}`;
    const marker = markerFor(shortHash(key, 12));
    const eff: Effect = { op: "comment", issue: ctx.n, body: body(marker), marker };
    const out = await runEffect(this.port, eff);
    if (out.status === "pending") {
      await this.savePending(ctx, { id: this.actionIdForKey(ctx.n, key), issue: ctx.n, reason: out.reason, effect: eff, at: ctx.ev.at, draft: { idempotency_key: key, summary: `reply: ${tag}`, changes: [{ entity: `comment:${ctx.n}:${shortHash(key, 6)}`, after: { comment_id: "$detail.comment_id", state: "posted" } }], decision_ids: [], actor: "issuedesk", source: { message_id: ctx.ev.event_id, quote: "" }, at: ctx.ev.at, id_prefix: `act-${ctx.n}-` } });
    }
  }

  private async doUndo(ctx: Ctx, actionId: string, publicOk: boolean): Promise<GateResult> {
    const { ev, result } = ctx;
    const applyGate = decideGate({ impact: "low", confidence: 1, flags: [] });
    const askGate = decideGate({ impact: "low", confidence: 1, flags: ["human_label_conflict"] }); // a person must look: escalate_to_maintainer
    const loc = await this.locate(ctx, actionId, "action");
    if (!loc) {
      await this.say(ctx, publicOk, (m) => unknownIdComment("action", actionId, m), `unknown:${actionId}`);
      result.steps.push({ id: `undo:${actionId}`, summary: "undo", gate: "hold", policy_row: "none", status: "skipped", reason: "unknown action id" });
      return { gate: "hold", policy_row: "none", description: "unknown action id" };
    }
    const pre = loc.ledger.precheckUndo(actionId);
    if (!pre.ok) {
      const r = pre.result;
      const reasons = r.status === "refused" ? [r.reason, ...r.diff.map((d) => `${d.entity} is now at version ${d.version_now}`)] : [r.status === "already_undone" ? "it was already undone" : r.status === "pending" ? "it is not confirmed yet" : "it is not known"];
      await this.say(ctx, publicOk, (m) => refusedUndoComment(actionId, reasons, m), `refused:${actionId}`);
      result.steps.push({ id: `undo:${actionId}`, summary: "undo", gate: r.status === "already_undone" ? "hold" : askGate.gate, policy_row: askGate.policy_row, status: "skipped", reason: reasons.join("; ") });
      return r.status === "already_undone" ? { gate: "hold", policy_row: "none", description: "already undone" } : askGate;
    }
    const target = pre.target;
    // the ledger knows what the desk did; the live issue shows whether a person changed it afterwards
    const live = await this.port.getIssue(loc.issue);
    const reasons: string[] = [];
    const effects: Effect[] = [];
    for (const ch of [...target.changes].reverse()) {
      const after = ch.after as Record<string, Json> | null;
      const kind = ch.entity.split(":")[0];
      if (kind === "label" && after?.present === true) {
        const label = ch.entity.split(":").slice(2).join(":");
        if (!live.labels.includes(label)) reasons.push(`label ${label} is no longer on the issue (a person removed it)`);
        effects.push({ op: "remove_label", issue: loc.issue, label });
      } else if (kind === "assignee" && after?.login) {
        const login = String(after.login);
        if (live.assignees.length !== 1 || live.assignees[0] !== login) reasons.push(`the assignee is no longer only ${login} (a person changed it)`);
        effects.push({ op: "unassign", issue: loc.issue, login });
      } else if (kind === "comment" && after?.comment_id) {
        effects.push({ op: "edit_comment", issue: loc.issue, comment_id: String(after.comment_id), body: withdrawnComment(actionId, ev.actor) });
      }
    }
    if (reasons.length > 0) {
      await this.say(ctx, publicOk, (m) => refusedUndoComment(actionId, reasons, m), `refused:${actionId}`);
      result.steps.push({ id: `undo:${actionId}`, summary: "undo", gate: askGate.gate, policy_row: askGate.policy_row, status: "skipped", reason: reasons.join("; ") });
      return askGate;
    }
    for (const eff of effects) {
      const out = await runEffect(this.port, eff);
      if (out.status === "pending") {
        result.steps.push({ id: `undo:${actionId}`, summary: "undo", gate: "hold", policy_row: "none", status: "failed", reason: out.reason });
        return { gate: "hold", policy_row: "none", description: out.reason };
      }
    }
    const u = await loc.ledger.undo(actionId, ev.actor, ev.at, []);
    if (u.status === "compensated") {
      result.action_ids.push(u.event.id);
      result.steps.push({ id: `undo:${actionId}`, summary: `undo ${actionId}: ${target.summary}`, gate: applyGate.gate, policy_row: applyGate.policy_row, status: "done", action_id: u.event.id });
      return applyGate;
    }
    if (u.status === "pending") await this.keepPending(ctx, loc.issue, u.event);
    result.steps.push({ id: `undo:${actionId}`, summary: "undo", gate: "hold", policy_row: "none", status: "pending", reason: u.status });
    return { gate: "hold", policy_row: "none", description: u.status };
  }

  private async doDecide(ctx: Ctx, verb: "approve" | "reject", propId: string, publicOk: boolean): Promise<GateResult> {
    const { ev, result } = ctx;
    const applyGate = decideGate({ impact: "low", confidence: 1, flags: [] });
    const loc = await this.locate(ctx, propId, "proposal");
    if (!loc) {
      await this.say(ctx, publicOk, (m) => unknownIdComment("proposal", propId, m), `unknown:${propId}`);
      result.steps.push({ id: `${verb}:${propId}`, summary: verb, gate: "hold", policy_row: "none", status: "skipped", reason: "unknown proposal id" });
      return { gate: "hold", policy_row: "none", description: "unknown proposal id" };
    }
    const entity = `proposal:${propId}`;
    const cur = loc.ledger.get(entity);
    const p = cur.data as { status: string; effects: Effect[]; kind: string; issue: number; [k: string]: Json } | null;
    if (!p || p.status !== "pending") {
      result.steps.push({ id: `${verb}:${propId}`, summary: verb, gate: "hold", policy_row: "none", status: "skipped", reason: `proposal is ${p?.status ?? "missing"}` });
      return { gate: "hold", policy_row: "none", description: "proposal is not pending" };
    }
    if (verb === "approve") {
      for (const eff of p.effects) {
        const out = await runEffect(this.port, eff);
        if (out.status === "pending" || out.status === "not_applied") {
          result.steps.push({ id: `approve:${propId}`, summary: "approve", gate: "hold", policy_row: "none", status: "failed", reason: out.reason });
          return { gate: "hold", policy_row: "none", description: out.reason };
        }
      }
    }
    const status = verb === "approve" ? "approved" : "rejected";
    const key = `${verb}|${propId}`;
    const res = await loc.ledger.commit({
      idempotency_key: key, summary: `${verb} ${propId} (${p.kind}) by ${ev.actor}`, decision_ids: [],
      changes: [{ entity, after: { ...(p as unknown as Record<string, Json>), status, decided_by: ev.actor, decided_at: ev.at } }], expect: { [entity]: cur.version },
      actor: ev.actor, source: { message_id: ev.event_id, quote: "" }, at: ev.at, id_prefix: `act-${loc.issue}-`,
    });
    const id = res.status === "committed" || res.status === "duplicate" || res.status === "pending" ? res.event.id : "";
    if (res.status === "pending") await this.keepPending(ctx, loc.issue, res.event);
    if (id) result.action_ids.push(id);
    result.steps.push({ id: `${verb}:${propId}`, summary: `${verb} ${propId}`, gate: applyGate.gate, policy_row: applyGate.policy_row, status: res.status === "pending" ? "pending" : "done", action_id: id });
    return applyGate;
  }

  // =================================================================== schedule: SLA reminders
  /** Run on a timer. For each issue with a scheduled reminder: stop if a person answered, remind the owner, then escalate. */
  async runSchedule(at: string): Promise<{ issue: number; step: string }[]> {
    const done: { issue: number; step: string }[] = await this.foldDelayedNotes();
    for (const n of await this.store.knownIssues()) {
      const { left } = await this.retryPending(n);
      if (left.length && !done.some((d) => d.issue === n && d.step === "ledger_pending")) done.push({ issue: n, step: "write_pending" });
      const ledger = await this.store.ledger(n);
      const nz = ledger.get(`nudge:${n}`);
      const s = nz.data as { owner: string; due_at: string; escalate_at: string; created_at: string; status: string } | null;
      if (!s || !["scheduled", "reminded"].includes(s.status)) continue;
      const now = new Date(at).getTime();
      const issue = await this.port.getIssue(n);
      if (issue.state !== "open") continue;
      const comments = await this.port.listComments(n);
      let answered = false;
      for (const c of comments) {
        if (c.body.includes("<!-- issuedesk:") || c.user === this.botLogin || new Date(c.created_at).getTime() < new Date(s.created_at).getTime()) continue;
        if (c.user === s.owner || WRITE_PERMISSIONS.has(await this.port.getPermission(c.user))) answered = true;
      }
      const mk = (status: string): ActionDraft => ({
        idempotency_key: `schedule|${n}|${status}|${s.created_at}`, summary: `reminder state for #${n}: ${status}`, changes: [{ entity: `nudge:${n}`, after: { ...s, status } }], expect: { [`nudge:${n}`]: nz.version },
        decision_ids: [], actor: "issuedesk", source: { message_id: `schedule:${at}`, quote: "" }, at, id_prefix: `act-${n}-`,
      });
      if (answered) {
        await ledger.commit(mk("acknowledged"));
        done.push({ issue: n, step: "acknowledged" });
        continue;
      }
      if (s.status === "scheduled" && now >= new Date(s.due_at).getTime()) {
        const key = `schedule|${n}|nudge|${s.created_at}`;
        const marker = markerFor(shortHash(key, 12));
        const out = await runEffect(this.port, { op: "comment", issue: n, body: nudgeComment(s.owner, this.config.sla_hours.nudge_owner_after, marker), marker });
        if (out.status === "pending") {
          done.push({ issue: n, step: "reminder_pending" });
          continue;
        }
        await ledger.commit(mk("reminded"));
        done.push({ issue: n, step: "reminded" });
      } else if (s.status === "reminded" && now >= new Date(s.escalate_at).getTime()) {
        const key = `schedule|${n}|escalate|${s.created_at}`;
        const marker = markerFor(shortHash(key, 12));
        const hs = this.config.maintainers.map((m) => m.login);
        const a = await runEffect(this.port, { op: "add_label", issue: n, label: "escalated" });
        const b = await runEffect(this.port, { op: "comment", issue: n, body: escalationComment(hs, s.owner, this.config.sla_hours.owner_acknowledge, marker), marker });
        if (a.status === "pending" || b.status === "pending") {
          done.push({ issue: n, step: "escalation_pending" });
          continue;
        }
        await ledger.commit(mk("escalated"));
        done.push({ issue: n, step: "escalated" });
      }
    }
    return done;
  }

  // =================================================================== delayed records
  /** How many open issues the hourly run reads comments of, looking for the desk's own delayed-record notes. */
  static readonly NOTE_SCAN_LIMIT = 50;

  /**
   * Writes the records that an earlier run could not (see settleLedger). A note is believed only when the desk itself wrote it
   * and only for the issue it sits on. The pending list is written first (that makes the record durable on the ledger branch),
   * then the list is worked off, then the decisions and the completion marker, and only then is the note marked as done.
   * Every step can be repeated: ids and idempotency keys keep a second pass from writing anything twice.
   */
  async foldDelayedNotes(): Promise<{ issue: number; step: string }[]> {
    const out: { issue: number; step: string }[] = [];
    let open: RawIssue[];
    try {
      open = (await this.port.listOpenIssues()).filter((i) => !i.pull_request).slice(0, Desk.NOTE_SCAN_LIMIT);
    } catch {
      return out; // GitHub cannot be read now; the next hourly run tries again
    }
    for (const issue of open) {
      let comments: Awaited<ReturnType<GithubPort["listComments"]>>;
      try {
        comments = await this.port.listComments(issue.number);
      } catch {
        continue;
      }
      for (const c of comments) {
        if (c.user !== this.botLogin) continue; // a copy written by a person is never believed
        const payload = parseDelayed(c.body, issue.number);
        if (!payload) continue;
        try {
          await this.foldOne(issue.number, payload, c.id);
          out.push({ issue: issue.number, step: "ledger_caught_up" });
        } catch {
          // left as it is; the note stays on the issue and the next hourly run tries again
          out.push({ issue: issue.number, step: "ledger_pending" });
        }
      }
    }
    return out;
  }

  private async foldOne(n: number, p: DelayedPayload, commentId: string): Promise<void> {
    const have = await this.store.loadPending(n);
    const merged = [...have, ...p.items.filter((i) => !have.some((h) => h.id === i.id))];
    if (merged.length !== have.length) await this.store.savePending(n, merged);
    await this.recoverPending(n);
    await this.store.appendDecisions(n, p.decisions);
    if (p.done && (await this.store.loadPending(n)).length === 0) {
      const ledger = await this.store.ledger(n);
      const res = await ledger.commit(p.done);
      if (res.status === "pending" || res.status === "conflict") throw new Error("the completion marker could not be written");
    }
    const out = await runEffect(this.port, { op: "edit_comment", issue: n, comment_id: commentId, body: caughtUpLedgerComment() });
    if (out.status === "pending") throw new Error(out.reason);
  }

  // =================================================================== reading the trail
  /** What was done, why (the decisions it cites), and whether it was undone. */
  async explain(actionId: string): Promise<{ event: ActionEvent; decisions: Decision[]; undone_by: string | null; issue: number } | null> {
    const hint = /^act-(\d+)-/.exec(actionId);
    const issues = [...(hint ? [Number(hint[1])] : []), ...(await this.store.knownIssues())].filter((x, i, a) => a.indexOf(x) === i);
    for (const n of issues) {
      const l = await this.store.ledger(n);
      const ev = l.findEvent(actionId);
      if (!ev) continue;
      const all = await this.store.readDecisions(n);
      const undone = l.allEvents().find((e) => e.compensates === actionId);
      return { event: ev, decisions: all.filter((d) => ev.decision_ids.includes(d.id)), undone_by: undone?.id ?? null, issue: n };
    }
    return null;
  }

  /** Everything a person has to look at: pending proposals, info flags and notes, unconfirmed writes. */
  async queue(): Promise<{ issue: number; kind: "proposal" | "info" | "note" | "pending_write"; id: string; text: string }[]> {
    const out: { issue: number; kind: "proposal" | "info" | "note" | "pending_write"; id: string; text: string }[] = [];
    for (const n of await this.store.knownIssues()) {
      const l = await this.store.ledger(n);
      for (const k of l.entityKeys("proposal:")) {
        const d = l.get(k).data as { id: string; status: string; kind: string; reason: string } | null;
        if (d && d.status === "pending") out.push({ issue: n, kind: "proposal", id: d.id, text: `${d.kind}: ${d.reason}  (approve with /desk approve ${d.id})` });
      }
      for (const k of l.entityKeys("info:")) out.push({ issue: n, kind: "info", id: k, text: stableStringify(l.get(k).data) });
      for (const k of l.entityKeys("note:")) {
        const d = l.get(k).data as { kind?: string } | null;
        if (d && d.kind && d.kind !== "info") out.push({ issue: n, kind: "note", id: k, text: stableStringify(d) });
        if (d && d.kind === "info") out.push({ issue: n, kind: "info", id: k, text: stableStringify(d) });
      }
      for (const p of await this.store.loadPending(n)) out.push({ issue: n, kind: "pending_write", id: p.id, text: p.reason });
    }
    return out;
  }
}

export { verifyEffect };
