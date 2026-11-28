// Hand-off queue: what is passed to a human.
//  - kind "approval": needs a human decision (approve / edit / reject). Counted as work for the human.
//  - kind "info": a flag the human may read but never has to act on (e.g. possible instruction injection).
//    Info entries are kept apart so a flood of hostile messages does not flood the human with approvals.
import { clone, shortHash, type Json } from "./util";

export type HandoffKind = "approval" | "info";
export type HandoffStatus = "pending" | "approved" | "rejected" | "seen";

export interface HandoffEntry {
  id: string;
  kind: HandoffKind;
  status: HandoffStatus;
  created_at: string;
  source: { message_id: string; sender: string; sender_role: string; quote: string };
  reason: string;
  policy_row: string;
  decision_ids: string[];
  flags: string[];
  notes: string[]; // facts for the human: low margin, claimed identity, unmatched sender, ...
  proposal: Json | null; // what would be applied if the human approves
  resolved?: { by: string; at: string; status: HandoffStatus; edits?: Json; action_ids?: string[] };
}

export type NewHandoff = Omit<HandoffEntry, "id" | "status" | "resolved">;

export class HandoffQueue {
  private entries: HandoffEntry[] = [];
  constructor(private readonly onChange?: (entries: HandoffEntry[]) => void) {}

  add(e: NewHandoff): HandoffEntry {
    const id = "h_" + shortHash([e.kind, e.source.message_id, e.policy_row, e.reason].join("|"), 10);
    const existing = this.entries.find((x) => x.id === id);
    if (existing) return existing;
    // "pending" on an info entry only means "not yet read"; it is never counted as waiting work
    const entry: HandoffEntry = { ...clone(e), id, status: "pending" };
    this.entries.push(entry);
    this.onChange?.(this.entries);
    return entry;
  }

  get(id: string): HandoffEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  list(filter: { kind?: HandoffKind; status?: HandoffStatus } = {}): HandoffEntry[] {
    return this.entries.filter((e) => (!filter.kind || e.kind === filter.kind) && (!filter.status || e.status === filter.status));
  }

  /** How many things wait for a human decision. Info entries are not counted. */
  approvalsWaiting(): number {
    return this.entries.filter((e) => e.kind === "approval" && e.status === "pending").length;
  }

  resolve(id: string, resolved: NonNullable<HandoffEntry["resolved"]>): HandoffEntry {
    const e = this.get(id);
    if (!e) throw new Error(`no hand-off entry ${id}`);
    e.status = resolved.status;
    e.resolved = clone(resolved);
    this.onChange?.(this.entries);
    return e;
  }

  load(entries: HandoffEntry[]): void {
    this.entries = clone(entries);
  }

  toJSON(): HandoffEntry[] {
    return this.entries;
  }
}
