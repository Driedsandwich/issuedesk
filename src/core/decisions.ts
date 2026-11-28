// Decision records: one decision, one line. Append-only.
import { stableStringify, shortHash, type Json } from "./util";

export type DecisionKind = "rule" | "matcher" | "llm";

/** A quoted piece of the source message. `text` is always an exact substring of the source. */
export interface Quote {
  text: string;
  start: number;
  end: number;
}

export interface DecisionInputs {
  source_id: string; // id of the message (or other source) the decision was taken from
  quotes: Quote[]; // exact quotes the decision relied on
  facts: Record<string, Json>; // other inputs (state read, roster role, ...)
}

export interface Decision {
  id: string;
  type: string; // e.g. "D1_intent"
  kind: DecisionKind;
  inputs: DecisionInputs;
  output: Json;
  confidence: number; // 0..1, built from rule/matcher evidence. Never taken from an LLM's own claim.
  policy_row: string | null; // set by decisions that go through the policy table
  actor: string; // "system" or the human who took/edited the decision
}

/** The id depends only on what was decided and about what, so replays give the same ids. */
export function decisionId(type: string, sourceId: string, scope: string, output: Json): string {
  return "d_" + shortHash([type, sourceId, scope, stableStringify(output)].join("|"), 10);
}

export function makeDecision(args: {
  type: string;
  kind: DecisionKind;
  source_id: string;
  scope?: string;
  quotes?: Quote[];
  facts?: Record<string, Json>;
  output: Json;
  confidence: number;
  policy_row?: string | null;
  actor?: string;
}): Decision {
  return {
    id: decisionId(args.type, args.source_id, args.scope ?? "", args.output),
    type: args.type,
    kind: args.kind,
    inputs: { source_id: args.source_id, quotes: args.quotes ?? [], facts: args.facts ?? {} },
    output: args.output,
    confidence: Math.round(Math.max(0, Math.min(1, args.confidence)) * 1000) / 1000,
    policy_row: args.policy_row ?? null,
    actor: args.actor ?? "system",
  };
}

export class DecisionLog {
  private readonly items: Decision[] = [];
  private readonly byId = new Map<string, Decision>();
  constructor(private readonly sink?: (line: string) => void) {}

  append(d: Decision): Decision {
    const existing = this.byId.get(d.id);
    if (existing) return existing; // same decision about the same thing: one line only
    this.items.push(d);
    this.byId.set(d.id, d);
    this.sink?.(JSON.stringify(d));
    return d;
  }

  get(id: string): Decision | undefined {
    return this.byId.get(id);
  }

  all(): readonly Decision[] {
    return this.items;
  }

  /** Loads lines written earlier (does not write them to the sink again). */
  load(jsonl: string): void {
    for (const line of jsonl.split("\n")) {
      if (!line.trim()) continue;
      const d = JSON.parse(line) as Decision;
      if (!this.byId.has(d.id)) {
        this.items.push(d);
        this.byId.set(d.id, d);
      }
    }
  }

  toJsonl(): string {
    return this.items.map((d) => JSON.stringify(d)).join("\n") + (this.items.length ? "\n" : "");
  }
}
