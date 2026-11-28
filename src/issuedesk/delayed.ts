// A ledger record that could not be written to the ledger branch is kept in a comment of the desk itself, in a hidden part,
// so that the next hourly run can write it. This file builds that comment's payload and, more important, decides how far
// a payload is believed when it is read back: only the desk's own comment, only for the issue it sits on, and only things
// the desk itself writes (ledger drafts for its own entities and the small GitHub writes it makes on its own).
import type { ActionDraft, Decision } from "../core";
import type { PendingItem } from "./store";

export interface DelayedPayload {
  v: 1;
  issue: number;
  event_id: string;
  items: PendingItem[];
  decisions: Decision[];
  /** The completion marker the run could not write because something was still pending. */
  done: ActionDraft | null;
}

const RE = /<!-- issuedesk:ledger-delayed ([A-Za-z0-9+/=]+) -->/;
/** A comment body larger than this is not put on an issue; the record is then reported as lost instead. */
export const MAX_PAYLOAD_CHARS = 40_000;
/** The GitHub writes that may travel in a note. Closing, locking and redacting are never carried: they only happen when a maintainer approves. */
const CARRIED_OPS = new Set(["add_label", "remove_label", "assign", "unassign", "comment", "edit_comment"]);

export function encodeDelayed(p: DelayedPayload): string | null {
  const b64 = Buffer.from(JSON.stringify(p), "utf8").toString("base64");
  return b64.length > MAX_PAYLOAD_CHARS ? null : `<!-- issuedesk:ledger-delayed ${b64} -->`;
}

function entityOk(entity: unknown, n: number): boolean {
  if (typeof entity !== "string") return false;
  const m = /^(label|assignee|comment|nudge|note|info|triage):(\d+)(?::|$)/.exec(entity);
  if (m) return Number(m[2]) === n;
  const p = /^proposal:prop-(\d+)-/.exec(entity);
  if (p) return Number(p[1]) === n;
  return /^event:[\w.:#-]{1,200}$/.test(entity);
}

function draftOk(d: unknown, n: number): d is ActionDraft {
  const x = d as ActionDraft | null;
  return !!x && typeof x.idempotency_key === "string" && typeof x.summary === "string" && Array.isArray(x.changes) && x.changes.length <= 20 && x.changes.every((c) => !!c && entityOk(c.entity, n)) && Array.isArray(x.decision_ids) && x.expect === undefined;
}

function itemOk(i: unknown, n: number): i is PendingItem {
  const x = i as PendingItem | null;
  if (!x || typeof x.id !== "string" || x.issue !== n || typeof x.reason !== "string" || typeof x.at !== "string" || !draftOk(x.draft, n)) return false;
  if (x.effect === null) return true;
  const e = x.effect as { op?: unknown; issue?: unknown } | undefined;
  return !!e && typeof e.op === "string" && CARRIED_OPS.has(e.op) && e.issue === n;
}

/** The payload of a desk note, or null when the text has none or it is not acceptable for this issue. The caller checks who wrote the comment. */
export function parseDelayed(body: string, issue: number): DelayedPayload | null {
  const m = RE.exec(body);
  if (!m) return null;
  let p: DelayedPayload;
  try {
    p = JSON.parse(Buffer.from(m[1]!, "base64").toString("utf8")) as DelayedPayload;
  } catch {
    return null;
  }
  if (!p || p.v !== 1 || p.issue !== issue || typeof p.event_id !== "string") return null;
  if (!Array.isArray(p.items) || p.items.length > 100 || !p.items.every((i) => itemOk(i, issue))) return null;
  if (!Array.isArray(p.decisions) || p.decisions.length > 100 || !p.decisions.every((d) => !!d && typeof d.id === "string")) return null;
  if (p.done !== null && !draftOk(p.done, issue)) return null;
  return p;
}
