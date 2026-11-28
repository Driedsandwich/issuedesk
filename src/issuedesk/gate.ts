// D5: the action gate. The table is data (policy.json); this file only evaluates it and keeps the order of severity.
import { evaluatePolicy, validatePolicy, type PolicyTable } from "../core";
import policyJson from "./policy.json";
import type { DeskConfig, Gate, Impact } from "./types";

export const POLICY = policyJson as unknown as PolicyTable;
const problems = validatePolicy(POLICY);
if (problems.length > 0) throw new Error("policy.json is invalid: " + problems.join("; "));

const SEVERITY: Record<Gate, number> = { apply: 0, ask_requester: 1, escalate_to_maintainer: 2, hold: 3, refuse: 4 };

export interface GateResult {
  gate: Gate;
  policy_row: string;
  description: string;
}

export function decideGate(input: { impact: Impact; confidence: number; flags: string[] }): GateResult {
  const r = evaluatePolicy(POLICY, input);
  return { gate: r.gate as Gate, policy_row: r.policy_row, description: r.description };
}

/** The overall gate is the most restrictive one; its row is the row that explains it. */
export function mostRestrictive(results: GateResult[]): GateResult {
  return results.reduce((a, b) => (SEVERITY[b.gate] > SEVERITY[a.gate] ? b : a), results[0] ?? { gate: "apply", policy_row: "none", description: "nothing to decide" });
}

/** Impact of a named action according to the owner's table. Unknown names are not allowed. */
export function impactOf(config: DeskConfig, name: string): { impact: Impact; automatic: boolean } | null {
  const a = config.allowed_actions.find((x) => x.name === name);
  return a ? { impact: a.impact, automatic: a.automatic } : null;
}
