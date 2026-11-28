// Action ledger: append-only event log with idempotency keys, versions and compensating events.
//
//  - Every state change is one ActionEvent: who, why (decision ids), the exact quote, and before/after + version of
//    every entity it touched. Nothing is ever edited or deleted; an undo is a new "compensation" event.
//  - commit() is idempotent: the same idempotency key never writes twice.
//  - If the backend write fails or times out, the event stays PENDING. Its entities are locked, and recover()
//    asks the backend whether the action is already there before it tries again (so there is no double apply).
//  - undo() refuses when an entity changed after the action (version mismatch) and returns a diff for a human.
import type { LedgerBackend } from "./backend";
import { clone, shortHash, stableStringify, withTimeout, type Json } from "./util";

export interface EntityState {
  data: Json | null;
  version: number;
}

export interface EntityChange {
  entity: string; // e.g. "item:I08", "loan:L001"
  before: Json | null;
  after: Json | null;
  version_before: number;
  version_after: number;
}

export interface ActionEvent {
  id: string;
  type: "action" | "compensation";
  idempotency_key: string;
  summary: string;
  changes: EntityChange[];
  decision_ids: string[];
  actor: string;
  source: { message_id: string; quote: string } | null;
  at: string;
  compensates?: string;
}

export interface ActionDraft {
  idempotency_key: string;
  summary: string;
  changes: { entity: string; after: Json | null }[];
  expect?: Record<string, number>; // entity -> version the planner read; the commit refuses if it moved
  decision_ids: string[];
  actor: string;
  source: { message_id: string; quote: string } | null;
  at: string;
  type?: "action" | "compensation";
  compensates?: string;
  id_prefix?: string;
}

export type CommitResult =
  | { status: "committed"; event: ActionEvent }
  | { status: "duplicate"; event: ActionEvent; committed: boolean }
  | { status: "conflict"; reason: string; entity?: string }
  | { status: "pending"; event: ActionEvent; reason: string };

export interface DiffEntry {
  entity: string;
  version_after_action: number;
  version_now: number;
  now: Json | null;
  would_restore: Json | null;
}

export type UndoResult =
  | { status: "compensated"; event: ActionEvent }
  | { status: "refused"; reason: string; diff: DiffEntry[] }
  | { status: "already_undone"; event: ActionEvent }
  | { status: "unknown_action" }
  | { status: "pending"; event: ActionEvent; reason: string };

export interface Journal {
  load(): ActionEvent[];
  save(pending: ActionEvent[]): void;
}

export class MemoryJournal implements Journal {
  private saved: ActionEvent[] = [];
  load(): ActionEvent[] {
    return clone(this.saved);
  }
  save(pending: ActionEvent[]): void {
    this.saved = clone(pending);
  }
}

export class LedgerCorruptError extends Error {
  constructor(public readonly problems: string[]) {
    super("ledger log is inconsistent: " + problems.join("; "));
    this.name = "LedgerCorruptError";
  }
}

/** `prefix` lets a product put a routing hint in the id (the desk puts the issue number there). */
export function actionIdFor(idempotencyKey: string, type: "action" | "compensation" = "action", prefix?: string): string {
  return prefix ? `${prefix}${shortHash(idempotencyKey, 8)}` : (type === "action" ? "a_" : "u_") + shortHash(idempotencyKey, 12);
}

export function applyChanges(state: Map<string, EntityState>, changes: EntityChange[]): void {
  for (const ch of changes) state.set(ch.entity, { data: clone(ch.after), version: ch.version_after });
}

export class ActionLedger {
  private readonly state = new Map<string, EntityState>();
  private readonly baseline = new Map<string, Json>();
  private readonly events: ActionEvent[] = [];
  private readonly pending = new Map<string, ActionEvent>();

  private constructor(
    private readonly backend: LedgerBackend,
    private readonly journal: Journal,
    private readonly timeoutMs: number,
  ) {}

  /** Opens the ledger: seeds the starting state, replays the backend log, restores unconfirmed actions. */
  static async open(
    backend: LedgerBackend,
    baseline: Record<string, Json>,
    opts: { journal?: Journal; timeoutMs?: number } = {},
  ): Promise<ActionLedger> {
    const ledger = new ActionLedger(backend, opts.journal ?? new MemoryJournal(), opts.timeoutMs ?? 5_000);
    for (const [entity, data] of Object.entries(baseline)) {
      ledger.baseline.set(entity, clone(data));
      ledger.state.set(entity, { data: clone(data), version: 0 });
    }
    const text = await backend.readLog();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      ledger.events.push(JSON.parse(line) as ActionEvent);
    }
    const check = ledger.replay();
    if (check.problems.length > 0) throw new LedgerCorruptError(check.problems);
    ledger.state.clear();
    for (const [k, v] of check.state) ledger.state.set(k, v);
    const known = new Set(ledger.events.map((e) => e.id));
    for (const ev of ledger.journal.load()) if (!known.has(ev.id)) ledger.pending.set(ev.id, ev);
    ledger.journal.save([...ledger.pending.values()]);
    return ledger;
  }

  // ---- reading ----
  get(entity: string): EntityState {
    return this.state.get(entity) ?? { data: null, version: 0 };
  }
  entityKeys(prefix: string): string[] {
    return [...this.state.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  allEvents(): readonly ActionEvent[] {
    return this.events;
  }
  findEvent(actionId: string): ActionEvent | undefined {
    return this.events.find((e) => e.id === actionId) ?? this.pending.get(actionId);
  }
  findByKey(key: string): { event: ActionEvent; committed: boolean } | undefined {
    const done = this.events.find((e) => e.idempotency_key === key);
    if (done) return { event: done, committed: true };
    for (const ev of this.pending.values()) if (ev.idempotency_key === key) return { event: ev, committed: false };
    return undefined;
  }
  pendingList(): ActionEvent[] {
    return [...this.pending.values()];
  }
  isLocked(entity: string): boolean {
    for (const ev of this.pending.values()) if (ev.changes.some((c) => c.entity === entity)) return true;
    return false;
  }

  /** Rebuilds the state from the starting state and the committed events, and checks the version chain. */
  replay(): { state: Map<string, EntityState>; problems: string[] } {
    const map = new Map<string, EntityState>();
    for (const [k, v] of this.baseline) map.set(k, { data: clone(v), version: 0 });
    const problems: string[] = [];
    const seenKeys = new Set<string>();
    for (const ev of this.events) {
      if (seenKeys.has(ev.idempotency_key)) problems.push(`idempotency key written twice: ${ev.id}`);
      seenKeys.add(ev.idempotency_key);
      for (const ch of ev.changes) {
        const cur = map.get(ch.entity) ?? { data: null, version: 0 };
        if (cur.version !== ch.version_before) {
          problems.push(`${ev.id}: ${ch.entity} expected version ${ch.version_before} but the log is at ${cur.version}`);
        }
      }
      applyChanges(map, ev.changes);
    }
    return { state: map, problems };
  }

  /** True when the live state equals what the log alone rebuilds. */
  verify(): { ok: boolean; problems: string[] } {
    const { state, problems } = this.replay();
    for (const [k, v] of state) {
      const live = this.state.get(k);
      if (!live || live.version !== v.version || stableStringify(live.data) !== stableStringify(v.data)) {
        problems.push(`live state of ${k} differs from the replayed log`);
      }
    }
    return { ok: problems.length === 0, problems };
  }

  // ---- writing ----
  async commit(draft: ActionDraft): Promise<CommitResult> {
    const type = draft.type ?? "action";
    const known = this.findByKey(draft.idempotency_key);
    if (known) return { status: "duplicate", event: known.event, committed: known.committed };

    const changes: EntityChange[] = [];
    for (const c of draft.changes) {
      if (this.isLocked(c.entity)) return { status: "conflict", reason: `${c.entity} has an unconfirmed write; not touching it`, entity: c.entity };
      const cur = this.get(c.entity);
      const expected = draft.expect?.[c.entity];
      if (expected !== undefined && expected !== cur.version) {
        return { status: "conflict", reason: `${c.entity} is at version ${cur.version}, not ${expected}`, entity: c.entity };
      }
      changes.push({ entity: c.entity, before: clone(cur.data), after: clone(c.after), version_before: cur.version, version_after: cur.version + 1 });
    }
    const event: ActionEvent = {
      id: actionIdFor(draft.idempotency_key, type, draft.id_prefix),
      type,
      idempotency_key: draft.idempotency_key,
      summary: draft.summary,
      changes,
      decision_ids: draft.decision_ids,
      actor: draft.actor,
      source: draft.source,
      at: draft.at,
      ...(draft.compensates ? { compensates: draft.compensates } : {}),
    };
    this.pending.set(event.id, event);
    this.journal.save([...this.pending.values()]); // written BEFORE the backend call, so a crash can be recovered
    return this.write(event);
  }

  private async write(event: ActionEvent): Promise<CommitResult> {
    try {
      await withTimeout(this.backend.appendEvent(JSON.stringify(event), `${event.summary} [action ${event.id}]`, event.id), this.timeoutMs, "ledger write");
    } catch (err) {
      return { status: "pending", event, reason: err instanceof Error ? err.message : String(err) };
    }
    this.finalize(event);
    return { status: "committed", event };
  }

  private finalize(event: ActionEvent): void {
    applyChanges(this.state, event.changes);
    this.events.push(event);
    this.pending.delete(event.id);
    this.journal.save([...this.pending.values()]);
  }

  /** For every unconfirmed action: ask the backend first. Only if it is absent is the write tried again. */
  async recover(): Promise<{ id: string; outcome: "found_in_backend" | "rewritten" | "still_pending"; reason?: string }[]> {
    const out: { id: string; outcome: "found_in_backend" | "rewritten" | "still_pending"; reason?: string }[] = [];
    for (const event of [...this.pending.values()]) {
      let present: boolean;
      try {
        present = await withTimeout(this.backend.hasAction(event.id), this.timeoutMs, "ledger check");
      } catch (err) {
        out.push({ id: event.id, outcome: "still_pending", reason: err instanceof Error ? err.message : String(err) });
        continue; // cannot see the backend: do not write blindly
      }
      if (present) {
        this.finalize(event);
        out.push({ id: event.id, outcome: "found_in_backend" });
        continue;
      }
      const res = await this.write(event);
      out.push(res.status === "committed" ? { id: event.id, outcome: "rewritten" } : { id: event.id, outcome: "still_pending", reason: res.status === "pending" ? res.reason : res.status });
    }
    return out;
  }

  /**
   * Looks at an undo without doing it: is the action known, already undone, or has something it touched changed since?
   * Products that must check the outside world (the live issue) before reversing call this first, then undo().
   */
  precheckUndo(actionId: string): { ok: true; target: ActionEvent } | { ok: false; result: UndoResult } {
    const target = this.events.find((e) => e.id === actionId);
    if (!target) {
      const p = this.pending.get(actionId);
      return { ok: false, result: p ? { status: "pending", event: p, reason: "the action is not confirmed in the backend yet" } : { status: "unknown_action" } };
    }
    if (target.type === "compensation") return { ok: false, result: { status: "refused", reason: "a compensating event cannot be undone; record a new action instead", diff: [] } };
    const done = this.events.find((e) => e.compensates === actionId);
    if (done) return { ok: false, result: { status: "already_undone", event: done } };

    const diff: DiffEntry[] = [];
    for (const ch of target.changes) {
      const cur = this.get(ch.entity);
      if (cur.version !== ch.version_after || this.isLocked(ch.entity)) {
        diff.push({ entity: ch.entity, version_after_action: ch.version_after, version_now: cur.version, now: clone(cur.data), would_restore: clone(ch.before) });
      }
    }
    if (diff.length > 0) return { ok: false, result: { status: "refused", reason: "an item changed after this action, so undoing it would overwrite a newer change", diff } };
    return { ok: true, target };
  }

  /** Undo = a compensating event. Refused (with a diff) when anything it touched changed after the action. */
  async undo(actionId: string, actor: string, at: string, decisionIds: string[] = []): Promise<UndoResult> {
    const pre = this.precheckUndo(actionId);
    if (!pre.ok) return pre.result;
    const target = pre.target;

    const res = await this.commit({
      idempotency_key: `undo:${actionId}`,
      summary: `Undo ${actionId}: ${target.summary}`,
      changes: [...target.changes].reverse().map((ch) => ({ entity: ch.entity, after: ch.before })),
      expect: Object.fromEntries(target.changes.map((ch) => [ch.entity, ch.version_after])),
      decision_ids: decisionIds,
      actor,
      source: target.source,
      at,
      type: "compensation",
      compensates: actionId,
    });
    if (res.status === "committed") return { status: "compensated", event: res.event };
    if (res.status === "pending") return { status: "pending", event: res.event, reason: res.reason };
    if (res.status === "duplicate") return { status: "already_undone", event: res.event };
    return { status: "refused", reason: res.reason, diff: [] };
  }
}
