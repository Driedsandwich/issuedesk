// Confidence x impact gate. The table is JSON data owned by the product; this file only evaluates it.
// First matching row wins and its id is returned, so every gate decision can name the row that made it.

export interface PolicyWhen {
  impact?: string[];
  permission_in?: string[];
  flags_all?: string[];
  flags_any?: string[];
  flags_none?: string[];
  confidence_gte?: number;
  confidence_lt?: number;
}

export interface PolicyRow {
  id: string;
  description: string;
  when: PolicyWhen;
  gate: string;
}

export interface PolicyTable {
  version: number;
  description?: string;
  rows: PolicyRow[];
  fallback: { id: string; gate: string; description: string };
}

export interface PolicyInput {
  impact: string;
  confidence: number;
  flags: string[];
  permission?: string;
}

export interface PolicyResult {
  gate: string;
  policy_row: string;
  description: string;
}

function matches(when: PolicyWhen, input: PolicyInput): boolean {
  const flags = new Set(input.flags);
  if (when.impact && !when.impact.includes(input.impact)) return false;
  if (when.permission_in && !(input.permission !== undefined && when.permission_in.includes(input.permission))) return false;
  if (when.flags_all && !when.flags_all.every((f) => flags.has(f))) return false;
  if (when.flags_any && !when.flags_any.some((f) => flags.has(f))) return false;
  if (when.flags_none && when.flags_none.some((f) => flags.has(f))) return false;
  if (when.confidence_gte !== undefined && !(input.confidence >= when.confidence_gte)) return false;
  if (when.confidence_lt !== undefined && !(input.confidence < when.confidence_lt)) return false;
  return true;
}

export function evaluatePolicy(table: PolicyTable, input: PolicyInput): PolicyResult {
  for (const row of table.rows) {
    if (matches(row.when, input)) return { gate: row.gate, policy_row: row.id, description: row.description };
  }
  return { gate: table.fallback.gate, policy_row: table.fallback.id, description: table.fallback.description };
}

/** Checks a table for mistakes that would silently change behaviour (duplicate ids, empty gates). */
export function validatePolicy(table: PolicyTable): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const row of table.rows) {
    if (seen.has(row.id)) problems.push(`duplicate policy row id ${row.id}`);
    seen.add(row.id);
    if (!row.gate) problems.push(`row ${row.id} has no gate`);
  }
  if (!table.fallback?.gate) problems.push("policy has no fallback gate");
  return problems;
}
