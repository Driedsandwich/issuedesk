// Where the per-issue ledger lives. One append-only file per issue, plus a decisions file and a small "pending" file.
// BackedStore works with any LedgerBackend (memory, local file, GitHub branch); the desk never sees which.
import { ActionLedger, MemoryBackend, MemoryJournal, type ActionDraft, type Decision, type LedgerBackend } from "../core";
import type { Effect } from "./effects";

export interface PendingItem {
  id: string;
  issue: number;
  reason: string;
  effect: Effect | null; // the GitHub write that was not confirmed (null when only the ledger record is missing)
  draft: ActionDraft; // the ledger record to write once the effect is confirmed; "$detail.x" values are filled from the verified effect
  at: string;
}

export interface LedgerStore {
  ledger(issue: number): Promise<ActionLedger>;
  readDecisions(issue: number): Promise<Decision[]>;
  appendDecisions(issue: number, decisions: Decision[]): Promise<void>;
  loadPending(issue: number): Promise<PendingItem[]>;
  savePending(issue: number, items: PendingItem[]): Promise<void>;
  knownIssues(): Promise<number[]>;
}

export interface BackedStoreOptions {
  ledgerBackend: (issue: number) => LedgerBackend;
  decisionsBackend: (issue: number) => LedgerBackend;
  pendingBackend: (issue: number) => LedgerBackend;
  list: () => Promise<number[]>;
  timeoutMs?: number;
}

export class BackedStore implements LedgerStore {
  private readonly ledgers = new Map<number, ActionLedger>();
  constructor(private readonly o: BackedStoreOptions) {}

  async ledger(issue: number): Promise<ActionLedger> {
    let l = this.ledgers.get(issue);
    if (!l) {
      l = await ActionLedger.open(this.o.ledgerBackend(issue), {}, { journal: new MemoryJournal(), timeoutMs: this.o.timeoutMs });
      this.ledgers.set(issue, l);
    }
    return l;
  }

  async readDecisions(issue: number): Promise<Decision[]> {
    const text = await this.o.decisionsBackend(issue).readLog();
    return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Decision);
  }

  async appendDecisions(issue: number, decisions: Decision[]): Promise<void> {
    if (decisions.length === 0) return;
    const have = new Set((await this.readDecisions(issue)).map((d) => d.id));
    const fresh = decisions.filter((d) => !have.has(d.id));
    if (fresh.length === 0) return;
    // one append = one commit on the ledger branch, however many decisions it holds
    await this.o.decisionsBackend(issue).appendEvent(fresh.map((d) => JSON.stringify(d)).join("\n"), `decisions for issue #${issue}`, `decisions-${issue}`);
  }

  async loadPending(issue: number): Promise<PendingItem[]> {
    const text = await this.o.pendingBackend(issue).readLog();
    const last = text.split("\n").filter((l) => l.trim()).pop();
    return last ? (JSON.parse(last) as { items: PendingItem[] }).items : [];
  }

  async savePending(issue: number, items: PendingItem[]): Promise<void> {
    const prior = await this.loadPending(issue);
    if (prior.length === 0 && items.length === 0) return;
    // append-only: the newest line is the current list
    await this.o.pendingBackend(issue).appendEvent(JSON.stringify({ items }), `pending list for issue #${issue}`, `pending-${issue}`);
  }

  knownIssues(): Promise<number[]> {
    return this.o.list();
  }
}

/** In-memory store for tests and dry runs. `seed` puts ledger lines in before the first read. */
export class MemoryStore extends BackedStore {
  readonly ledgerFiles = new Map<number, MemoryBackend>();
  readonly decisionFiles = new Map<number, MemoryBackend>();
  readonly pendingFiles = new Map<number, MemoryBackend>();
  constructor(seed: Record<number, string> = {}, wrap?: (b: MemoryBackend, issue: number) => LedgerBackend) {
    const ledgerFiles = new Map<number, MemoryBackend>();
    const decisionFiles = new Map<number, MemoryBackend>();
    const pendingFiles = new Map<number, MemoryBackend>();
    const get = (m: Map<number, MemoryBackend>, n: number, initial = "") => {
      let b = m.get(n);
      if (!b) m.set(n, (b = new MemoryBackend(initial)));
      return b;
    };
    super({
      ledgerBackend: (n) => {
        const b = get(ledgerFiles, n, seed[n] ?? "");
        return wrap ? wrap(b, n) : b;
      },
      decisionsBackend: (n) => get(decisionFiles, n),
      pendingBackend: (n) => get(pendingFiles, n),
      list: async () => [...new Set([...ledgerFiles.keys(), ...Object.keys(seed).map(Number)])].sort((a, b) => a - b),
    });
    this.ledgerFiles = ledgerFiles;
    this.decisionFiles = decisionFiles;
    this.pendingFiles = pendingFiles;
  }
}
