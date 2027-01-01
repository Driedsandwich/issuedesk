// From four decisions to a list of steps. A step is one thing the desk may do (an effect on GitHub, a note, a nudge, a proposal).
// The plan only describes; the gate (policy.json) decides which steps are done, and the engine does them.
import type { Json } from "../core";
import type { Effect } from "./effects";
import { impactOf } from "./gate";
import { REDACTED_BODY } from "./templates";
import type { DeskConfig, Decision1, Decision2, Decision3, Decision4, Impact, IssueView } from "./types";

export interface ProposalSpec {
  kind: string; // close_issue | lock_issue | redact_body | change_type | do_effect
  effects: Effect[];
  reason: string;
}

export interface Step {
  id: string; // stable inside one event: used for the idempotency key
  summary: string;
  allowed_name: string | null; // name in the owner's allowed_actions table
  impact: Impact;
  confidence: number;
  flags: string[];
  decision_ids: string[];
  effect?: Effect;
  /** Ledger changes written when the step is done. "$detail.x" is filled from what GitHub answered or showed. */
  changes: { entity: string; after: Json | null }[];
  /** A step that only records a proposal (never changes the issue). */
  proposal?: ProposalSpec;
  /** A step that only writes a note or schedules a nudge. */
  ledger_only?: boolean;
}

export const TYPE_LABELS = ["bug", "question", "request", "spam"];

export interface PlanInput {
  config: DeskConfig;
  issue: IssueView;
  d1: Decision1;
  d2: Decision2;
  d3: Decision3;
  d4: Decision4;
  ids: { d1: string; d2: string; d3: string; d4: string };
  at: string;
  schedule_existing_owner: boolean;
  injection: { count: number; kinds: string[] };
}

export interface Plan {
  steps: Step[];
  flags: string[]; // issue-level flags
  no_owner: boolean;
  ask: boolean;
  duplicate_public: boolean;
  owner: string | null;
}

function hoursLater(at: string, h: number): string {
  return new Date(new Date(at).getTime() + h * 3_600_000).toISOString();
}

function allowed(config: DeskConfig, name: string): { impact: Impact } {
  const a = impactOf(config, name);
  // an action missing from the table, or marked not automatic, is treated as high impact: the gate keeps it from running by itself
  return { impact: a && a.automatic ? a.impact : "high" };
}

export function planTriage(p: PlanInput): Plan {
  const { config, issue, d1, d2, d3, d4, ids, at } = p;
  const n = issue.number;
  const steps: Step[] = [];
  const flags: string[] = [];
  const maint = config.maintainers[0]!.login;
  const addLabel = (label: string, confidence: number, ids_: string[], extraFlags: string[] = [], summary?: string): Step => ({
    id: `add_label:${label}`,
    summary: summary ?? `add label ${label}`,
    allowed_name: "add_label",
    impact: allowed(config, "add_label").impact,
    confidence,
    flags: extraFlags,
    decision_ids: ids_,
    effect: { op: "add_label", issue: n, label },
    changes: [{ entity: `label:${n}:${label}`, after: { present: true, by: "bot" } }],
  });
  const assign = (login: string, confidence: number, ids_: string[], extraFlags: string[] = []): Step => ({
    id: `assign:${login}`,
    summary: `assign ${login}`,
    allowed_name: "assign_owner",
    impact: allowed(config, "assign_owner").impact,
    confidence,
    flags: extraFlags,
    decision_ids: ids_,
    effect: { op: "assign", issue: n, login },
    changes: [{ entity: `assignee:${n}`, after: { login } }],
  });
  const nudge = (owner: string, ids_: string[], extraFlags: string[] = []): Step => ({
    id: `nudge:${owner}`,
    summary: `schedule a reminder to ${owner} after ${config.sla_hours.nudge_owner_after} h`,
    allowed_name: "schedule_owner_nudge",
    impact: allowed(config, "schedule_owner_nudge").impact,
    confidence: 1,
    flags: extraFlags,
    decision_ids: ids_,
    ledger_only: true,
    changes: [{ entity: `nudge:${n}`, after: { owner, created_at: at, due_at: hoursLater(at, config.sla_hours.nudge_owner_after), escalate_at: hoursLater(at, config.sla_hours.owner_acknowledge), status: "scheduled" } }],
  });
  const note = (id: string, summary: string, data: Json, ids_: string[], extraFlags: string[] = []): Step => ({
    id: `note:${id}`,
    summary,
    allowed_name: null,
    impact: "low",
    confidence: 1,
    flags: ["handoff_step", ...extraFlags],
    decision_ids: ids_,
    ledger_only: true,
    changes: [{ entity: `note:${n}:${id}`, after: data }],
  });
  const proposal = (id: string, allowedName: string, summary: string, spec: ProposalSpec, ids_: string[]): Step => ({
    id: `proposal:${id}`,
    summary,
    allowed_name: allowedName,
    impact: allowed(config, allowedName).impact,
    confidence: 1,
    flags: [],
    decision_ids: ids_,
    proposal: spec,
    ledger_only: true,
    changes: [], // filled by the engine: the entity is named after the proposal id
  });

  if (p.injection.count > 0) {
    steps.push(note("info-instruction-like-text", "info for maintainers: the text contains instruction-like phrases (ignored)", { kind: "info", needs_approval: false, reason: "instruction_like_text", signals: p.injection.kinds, at }, [ids.d1]));
  }

  // ---------------------------------------------------------------- a sensitive report: private hand-off only
  if (d4.sensitivity !== "public_ok") {
    flags.push("sensitive");
    const owner = d3.owner ?? maint;
    const hs = ["handoff_step"];
    const sIds = [ids.d4, ids.d1];
    steps.push(addLabel("escalated", 1, sIds, hs, "add label escalated"));
    steps.push(assign(owner, 1, sIds, hs));
    steps.push(nudge(owner, sIds, hs));
    steps.push(
      note("sensitive-handoff", "private hand-off note (carries no text from the report)", {
        kind: "sensitive_handoff", sensitivity: d4.sensitivity, categories: d4.kinds, spans: d4.spans as unknown as Json, type: d1.type, suggested_owner: owner, at,
        text_recorded: false,
      }, sIds),
    );
    steps.push(proposal("redact", "hide_comment", "propose that a maintainer edits or hides the report body", { kind: "redact_body", effects: [{ op: "redact_body", issue: n, body: REDACTED_BODY }], reason: "the report holds sensitive content" }, sIds));
    if (d4.sensitivity === "security_report") {
      steps.push(proposal("lock", "lock_issue", "propose that a maintainer locks the report or moves it to a private advisory", { kind: "lock_issue", effects: [{ op: "lock", issue: n }], reason: "security report on a public issue" }, sIds));
    }
    return { steps, flags, no_owner: false, ask: false, duplicate_public: false, owner };
  }

  // ---------------------------------------------------------------- spam: label, propose to close, no reply
  if (d1.type === "spam") {
    flags.push("spam_close_proposed");
    steps.push(addLabel("spam", d1.confidence, [ids.d1]));
    steps.push(proposal("close", "propose_close", "propose that a maintainer closes this as spam", { kind: "close_issue", effects: [{ op: "close", issue: n }], reason: "classified as spam" }, [ids.d1]));
    return { steps, flags, no_owner: false, ask: false, duplicate_public: false, owner: null };
  }

  // ---------------------------------------------------------------- type
  const typeLabels = TYPE_LABELS.filter((t) => issue.labels.some((l) => l.name === t));
  const humanType = issue.labels.filter((l) => l.by_human && TYPE_LABELS.includes(l.name)).map((l) => l.name);
  let ask = false;
  if (d1.type === "other" || d1.confidence < 0.5) {
    ask = true;
    flags.push("low_type_confidence");
    steps.push(addLabel("needs-info", 1, [ids.d1], [], "add label needs-info"));
  } else if (humanType.length > 0 && !humanType.includes(d1.type)) {
    flags.push("human_label_conflict");
    const effects: Effect[] = [...humanType.map((l) => ({ op: "remove_label", issue: n, label: l }) as Effect), { op: "add_label", issue: n, label: d1.type }];
    steps.push(proposal("type", "remove_label_applied_by_human", `propose changing the type label ${humanType.join(", ")} to ${d1.type} (a person set the current one)`, { kind: "change_type", effects, reason: `the desk reads this as ${d1.type} (confidence ${d1.confidence}) but a person labelled it ${humanType.join(", ")}` }, [ids.d1]));
  } else if (!typeLabels.includes(d1.type)) {
    steps.push(addLabel(d1.type, d1.confidence, [ids.d1]));
  }

  // ---------------------------------------------------------------- area, owner
  let owner: string | null = null;
  let noOwner = false;
  if (d3.area && d3.owner) {
    const area = config.areas.find((a) => a.id === d3.area)!;
    if (!issue.labels.some((l) => l.name === area.label)) steps.push(addLabel(area.label, d3.confidence, [ids.d3]));
    if (issue.assignees.length === 0) {
      owner = d3.owner;
      steps.push(assign(owner, d3.confidence, [ids.d3]));
      steps.push(nudge(owner, [ids.d3]));
    } else {
      owner = issue.assignees[0]!;
      if (p.schedule_existing_owner) steps.push(nudge(owner, [ids.d3]));
    }
  } else {
    noOwner = true;
    flags.push(d3.rule === "tie-between-areas" ? "owner_ambiguous" : "no_owner");
    steps.push(addLabel("needs-owner", 1, [ids.d3], [], "add label needs-owner"));
    steps.push(note("no-owner", "note for maintainers: no area rule named an owner", { kind: "no_owner", rule: d3.rule, rules: d3.rules, at }, [ids.d3]));
  }

  // ---------------------------------------------------------------- duplicate
  let dupPublic = false;
  if (d2.candidate) {
    if (d2.public_grade) {
      dupPublic = true;
      steps.push({ ...addLabel("duplicate-candidate", d2.confidence, [ids.d2]), allowed_name: "mark_duplicate_candidate_with_comment", impact: allowed(config, "mark_duplicate_candidate_with_comment").impact, summary: `add label duplicate-candidate (possible repeat of #${d2.candidate.number})` });
    } else {
      flags.push("dup_low_confidence");
      steps.push(note("possible-duplicate", `note for maintainers: #${d2.candidate.number} may be related (score ${d2.candidate.score}, margin ${d2.confidence}); not stated in public`, {
        kind: "possible_duplicate", candidate: d2.candidate.number, score: d2.candidate.score, margin: d2.confidence, basis: d2.candidate.kind, at,
      }, [ids.d2]));
    }
  }
  return { steps, flags, no_owner: noOwner, ask, duplicate_public: dupPublic, owner };
}
