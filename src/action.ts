// GitHub Actions entry point. Reads the event JSON GitHub wrote to a file (GITHUB_EVENT_PATH), never anything from the
// command line or from the text of an issue, and runs the desk. Token and repository come from the environment.
import { readFileSync } from "node:fs";
import { appendFileSync } from "node:fs";
import { RestGithub } from "./github/rest";
import { ensureLedgerBranch, githubStore } from "./github/store";
import { loadConfig } from "./issuedesk/config";
import { Desk, type DeskResult } from "./issuedesk/engine";
import type { DeskEvent } from "./issuedesk/types";

interface Payload {
  action?: string;
  sender?: { login: string; type?: string };
  issue?: { number: number; id: number; updated_at?: string; pull_request?: unknown };
  comment?: { id: number; body: string; user?: { login: string } };
}

export function toDeskEvent(name: string, p: Payload, now: string): DeskEvent | null {
  if (name === "issues" && p.issue && p.action) {
    return { event_id: `issues.${p.action}:${p.issue.number}:${p.issue.updated_at ?? p.issue.id}`, name: "issues", action: p.action, actor: p.sender?.login ?? "", actor_is_bot: p.sender?.type === "Bot", issue_number: p.issue.number, at: now };
  }
  if (name === "issue_comment" && p.issue && p.comment && p.action) {
    return { event_id: `issue_comment.${p.action}:${p.comment.id}`, name: "issue_comment", action: p.action, actor: p.comment.user?.login ?? p.sender?.login ?? "", actor_is_bot: p.sender?.type === "Bot", issue_number: p.issue.number, comment: { id: String(p.comment.id), body: p.comment.body }, at: now };
  }
  return null;
}

/**
 * The job fails (1) if a command failed without a saved retry, the desk's record could not be put anywhere durable,
 * or an unexpected error stopped the run. A record that is pending on the ledger branch, or delayed in a note on the issue
 * for the next hourly run, is a success with a warning: the work on the issue is done and nothing will be forgotten.
 * The rule is written down in docs/ACCOUNTABILITY.md ("When a run succeeds and when it fails").
 */
export function exitCodeFor(r: Pick<DeskResult, "ledger"> & Partial<Pick<DeskResult, "steps">>): 0 | 1 {
  return r.ledger === "lost" || r.steps?.some((s) => s.status === "failed") ? 1 : 0;
}

function summary(r: DeskResult): string {
  const rows = r.steps.map((s) => `| ${s.id} | ${s.gate} | ${s.status} | ${s.action_id ?? ""} |`).join("\n");
  const ledger = r.ledger === "recorded" ? "" : `\n> Ledger: **${r.ledger}**. ${r.ledger === "pending" ? "Some writes wait in the pending list on the desk-ledger branch; the next event or hourly run finishes them." : r.ledger === "delayed" ? "The desk-ledger branch refused the record; it is kept in a note on the issue and the next hourly run writes it." : "The record of this event could not be put anywhere durable. This job is marked failed so that a maintainer looks."}\n`;
  return `### Issue Desk: #${r.issue_number} (${r.mode})\n${ledger}\nD1 ${r.d.D1_type} | D2 ${r.d.D2_duplicate ?? "none"} | D3 ${r.d.D3_owner ?? "none"} | D4 ${r.d.D4_sensitivity} | **D5 ${r.d.D5_gate}** (${r.policy_row})\n\n| step | gate | status | action id |\n|---|---|---|---|\n${rows}\n`;
}

async function main(): Promise<void> {
  const name = process.env.GITHUB_EVENT_NAME ?? "";
  const path = process.env.GITHUB_EVENT_PATH;
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY must be set");
  const config = loadConfig(process.env.DESK_CONFIG ?? ".github/desk_config.json");
  const port = RestGithub.fromEnv();
  await ensureLedgerBranch({ repo, token });
  const desk = new Desk({ config, port, store: githubStore({ repo, token }) });
  const now = new Date().toISOString();
  let text: string;
  if (name === "schedule" || name === "workflow_dispatch") {
    const did = await desk.runSchedule(now);
    for (const d of did) if (d.step.endsWith("_pending")) console.log(`::warning title=Issue Desk::#${d.issue}: ${d.step}. The next hourly run will check again.`);
    text = `### Issue Desk: scheduled run\n\n${did.length === 0 ? "Nothing was due." : did.map((d) => `- #${d.issue}: ${d.step}`).join("\n")}\n`;
  } else {
    if (!path) throw new Error("GITHUB_EVENT_PATH is not set");
    const ev = toDeskEvent(name, JSON.parse(readFileSync(path, "utf8")) as Payload, now);
    if (!ev) {
      console.log(`event ${name} is not handled`);
      return;
    }
    const result = await desk.handle(ev);
    text = summary(result);
    if (result.steps.some((s) => s.status === "failed")) console.log(`::error title=Issue Desk::#${result.issue_number}: a command could not be confirmed. Check the issue before retrying it manually.`);
    if (result.ledger === "delayed" || result.ledger === "pending") console.log(`::warning title=Issue Desk::#${result.issue_number}: the record is ${result.ledger}; it will be written later`);
    if (result.ledger === "lost") console.log(`::error title=Issue Desk::#${result.issue_number}: the record of this event could not be stored anywhere`);
    process.exitCode = exitCodeFor(result);
  }
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}

if (process.env.GITHUB_ACTIONS === "true" || process.env.ISSUEDESK_RUN === "1") {
  main().catch((err) => {
    console.error("issuedesk failed:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
