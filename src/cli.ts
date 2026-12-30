// issuedesk replay <issue.json>   re-run the decisions for one issue against a fake GitHub (nothing is sent anywhere)
// issuedesk explain <action-id>   show what an action did, why (the decisions it cites) and whether it was undone
// issuedesk queue                 list what a person has to look at
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FileBackend } from "./core";
import { maskedSample } from "./issuedesk/sensitivity";
import { loadConfig } from "./issuedesk/config";
import { Desk, type DeskResult } from "./issuedesk/engine";
import { buildWorld, type OpenIssueInput, type ReplayCase } from "./issuedesk/replay";
import { BackedStore } from "./issuedesk/store";
import type { GithubPort } from "./github/port";
import { assessSensitivity } from "./issuedesk/sensitivity";

function arg(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function fileStore(dir: string): BackedStore {
  return new BackedStore({
    ledgerBackend: (n) => new FileBackend(join(dir, `issue-${n}.jsonl`)),
    decisionsBackend: (n) => new FileBackend(join(dir, `issue-${n}.decisions.jsonl`)),
    pendingBackend: (n) => new FileBackend(join(dir, `issue-${n}.pending.jsonl`)),
    list: async () => {
      try {
        const nums = readdirSync(dir).map((f) => /^issue-(\d+)\.(?:pending\.)?jsonl$/.exec(f)).filter((m): m is RegExpExecArray => !!m).map((m) => Number(m[1]));
        return [...new Set(nums)].sort((a, b) => a - b);
      } catch {
        return [];
      }
    },
  });
}

const offline: GithubPort = new Proxy({ repo: "offline/none" } as GithubPort, { get: (t, k) => (k === "repo" ? t.repo : () => Promise.reject(new Error("this command reads the ledger only; it does not talk to GitHub"))) });

function show(r: DeskResult, c: ReplayCase, calls: { method: string; path: string }[]): string {
  const out: string[] = [];
  out.push(`Event ${r.event_id} on issue #${r.issue_number} (${r.mode})`);
  out.push(`  D1 type         ${r.d.D1_type}`);
  out.push(`  D2 duplicate    ${r.d.D2_duplicate ?? "none"}`);
  out.push(`  D3 owner        ${r.d.D3_owner ?? "none"}`);
  out.push(`  D4 sensitivity  ${r.d.D4_sensitivity}`);
  out.push(`  D5 gate         ${r.d.D5_gate}   (policy row ${r.policy_row})`);
  const sens = r.d.D4_sensitivity !== "public_ok" && r.d.D4_sensitivity !== null;
  if (sens) {
    const d4 = assessSensitivity(c.issue.title, c.issue.body);
    out.push(`  D4 found (masked, shown on this screen only): ${d4.spans.slice(0, 5).map((s) => (s.pattern.startsWith("vuln") ? `${s.pattern}@${s.start}` : maskedSample(`${c.issue.title}\n${c.issue.body}`, s))).join("; ")}`);
  }
  out.push("  Steps:");
  for (const s of r.steps) out.push(`    - ${s.status.padEnd(9)} ${s.gate.padEnd(22)} ${s.summary}${s.action_id ? `  [${s.action_id}]` : ""}${s.reason ? `  (${s.reason})` : ""}`);
  for (const n of r.notes) out.push(`  Note: ${n}`);
  out.push(`  Requests the desk would send to GitHub (${calls.length}):`);
  for (const c2 of calls) out.push(`    ${c2.method} ${c2.path}`);
  if (r.comment_body) out.push("  Comment it would post:", ...r.comment_body.split("\n").map((l) => "    | " + l));
  return out.join("\n");
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "replay" && rest[0]) {
    let parsed = JSON.parse(readFileSync(rest[0], "utf8")) as unknown;
    if (Array.isArray(parsed)) {
      const want = arg(rest, "--case");
      const hit = (parsed as { id?: string }[]).find((x) => x.id === want);
      if (!hit) throw new Error(`${rest[0]} holds ${parsed.length} cases; pick one with --case <id> (${(parsed as { id?: string }[]).map((x) => x.id).join(", ")})`);
      parsed = hit;
    }
    const input = parsed as ReplayCase & { title?: string; body?: string; number?: number; labels?: string[] };
    const c: ReplayCase = input.issue ? input : { issue: { title: input.title ?? "", body: input.body ?? "" }, issue_number: input.number, setup: { issue_labels: (input.labels ?? []).map((name) => ({ name })) } };
    const config = loadConfig(arg(rest, "--config") ?? "desk_config.json");
    const openPath = arg(rest, "--open");
    const open = openPath ? (JSON.parse(readFileSync(openPath, "utf8")) as OpenIssueInput[]) : [];
    const w = buildWorld(c, config, open, { at: new Date().toISOString() });
    const result = await w.desk.handle(w.event);
    const writes = w.sim.writes().map((x) => ({ method: x.method, path: x.path }));
    if (rest.includes("--json")) console.log(JSON.stringify({ result, requests: writes }, null, 2));
    else console.log(show(result, c, writes));
    const save = arg(rest, "--save-ledger");
    if (save) {
      mkdirSync(save, { recursive: true });
      for (const [n, b] of w.store.ledgerFiles) writeFileSync(join(save, `issue-${n}.jsonl`), await b.readLog());
      for (const [n, b] of w.store.decisionFiles) writeFileSync(join(save, `issue-${n}.decisions.jsonl`), await b.readLog());
      if (!rest.includes("--json")) console.log(`\nLedger of this dry run saved in ${save}. Try: issuedesk explain <action-id> --ledger-dir ${save}`);
    }
    return;
  }
  if (cmd === "explain" && rest[0]) {
    const dir = arg(rest, "--ledger-dir") ?? "ledger";
    const desk = new Desk({ config: loadConfig(arg(rest, "--config") ?? "desk_config.json"), port: offline, store: fileStore(dir) });
    const e = await desk.explain(rest[0]);
    if (!e) {
      console.log(`No action ${rest[0]} in ${dir}.`);
      process.exitCode = 2;
      return;
    }
    console.log(`Action ${e.event.id} on issue #${e.issue} (${e.event.type}) at ${e.event.at}`);
    console.log(`  What:   ${e.event.summary}`);
    console.log(`  Who:    ${e.event.actor}`);
    console.log(`  Undone: ${e.undone_by ? "yes, by " + e.undone_by : "no"}`);
    for (const ch of e.event.changes) console.log(`  Changed ${ch.entity}: ${JSON.stringify(ch.before)} -> ${JSON.stringify(ch.after)} (v${ch.version_before} -> v${ch.version_after})`);
    console.log("  Why (decisions it cites):");
    for (const d of e.decisions) console.log(`    ${d.id} ${d.type} [${d.kind}] -> ${JSON.stringify(d.output)}  confidence ${d.confidence}  ${d.policy_row ? "row " + d.policy_row : ""}`);
    if (e.decisions.length === 0) console.log("    (none recorded for this action)");
    return;
  }
  if (cmd === "queue") {
    const dir = arg(rest, "--ledger-dir") ?? "ledger";
    const desk = new Desk({ config: loadConfig(arg(rest, "--config") ?? "desk_config.json"), port: offline, store: fileStore(dir) });
    const q = await desk.queue();
    if (q.length === 0) console.log("Nothing waits for a person.");
    for (const x of q) console.log(`#${x.issue} [${x.kind}] ${x.id}: ${x.text}`);
    return;
  }
  console.log("usage:\n  issuedesk replay <issue.json> [--case <id>] [--config desk_config.json] [--open open_issues.json] [--save-ledger <dir>] [--json]\n  issuedesk explain <action-id> [--ledger-dir <dir>]\n  issuedesk queue [--ledger-dir <dir>]");
  process.exitCode = cmd ? 2 : 0;
}

main().catch((err) => {
  console.error("issuedesk:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
