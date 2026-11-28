import { readFileSync } from "node:fs";
import type { DeskConfig } from "./types";

export function parseConfig(json: unknown): DeskConfig {
  const c = json as Partial<DeskConfig>;
  const bad: string[] = [];
  if (!Array.isArray(c.areas) || c.areas.length === 0) bad.push("areas");
  if (!Array.isArray(c.labels)) bad.push("labels");
  if (!c.sla_hours || typeof c.sla_hours.nudge_owner_after !== "number") bad.push("sla_hours");
  if (!Array.isArray(c.maintainers) || c.maintainers.length === 0) bad.push("maintainers");
  if (!Array.isArray(c.allowed_actions)) bad.push("allowed_actions");
  if (bad.length > 0) throw new Error("desk config is missing or malformed: " + bad.join(", "));
  return c as DeskConfig;
}

export function loadConfig(path: string): DeskConfig {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}
