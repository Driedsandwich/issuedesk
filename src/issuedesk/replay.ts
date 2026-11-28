// Builds a small fake world (a SimGitHub plus an in-memory ledger) from a case-shaped JSON, so a case can be replayed
// through the same code that runs in GitHub Actions. Nothing leaves the machine.
import type { ActionEvent, Json } from "../core";
import { RestGithub } from "../github/rest";
import { SimGitHub } from "../github/sim";
import { Desk } from "./engine";
import { MemoryStore } from "./store";
import type { DeskConfig, DeskEvent } from "./types";

export interface ReplayCase {
  id?: string;
  event?: string; // "issues.opened" | "issue_comment.created"
  actor?: string;
  actor_has_write?: boolean;
  issue: { title: string; body: string };
  comment?: string;
  issue_number?: number;
  delivery?: { id: string };
  setup?: {
    issue_labels?: { name: string; applied_by?: string; by_human?: boolean; action_id?: string }[];
    assignee?: string | null;
    bot_actions?: { id: string; type: string; label?: string; comment_id?: string; changed_by_human_since?: boolean }[];
    pending_proposals?: { id: string; type: string; issue_number: number }[];
  };
}

export interface OpenIssueInput {
  number: number;
  title: string;
  body: string;
  labels?: string[];
}

export const REPLAY_AT = "2026-11-28T12:00:00.000Z";

function seedEvent(id: string, changes: { entity: string; after: Json }[], summary: string): string {
  const ev: ActionEvent = {
    id, type: "action", idempotency_key: `seed:${id}`, summary,
    changes: changes.map((c) => ({ entity: c.entity, before: null, after: c.after, version_before: 0, version_after: 1 })),
    decision_ids: [], actor: "issuedesk", source: null, at: "2026-11-28T08:00:00.000Z",
  };
  return JSON.stringify(ev);
}

export interface World {
  sim: SimGitHub;
  store: MemoryStore;
  desk: Desk;
  event: DeskEvent;
  issueNumber: number;
}

export function buildWorld(c: ReplayCase, config: DeskConfig, open: OpenIssueInput[] = [], opts: { at?: string; sim?: SimGitHub; store?: MemoryStore } = {}): World {
  const n = c.issue_number ?? 1000;
  const sim = opts.sim ?? new SimGitHub();
  const actor = c.actor ?? "requester-demo";
  for (const m of config.maintainers) {
    sim.permissions.set(m.login, "write");
    sim.assignable.add(m.login);
  }
  for (const a of config.areas) sim.assignable.add(a.owner);
  if (!sim.permissions.has(actor)) sim.permissions.set(actor, c.actor_has_write ? "write" : "read");
  for (const o of open) if (!sim.issues.has(o.number)) sim.addIssue({ number: o.number, title: o.title, body: o.body, labels: o.labels ?? [] });

  const setup = c.setup ?? {};
  const labels = (setup.issue_labels ?? []).map((l) => l.name);
  const humanChanged = new Set((setup.bot_actions ?? []).filter((a) => a.changed_by_human_since && a.label).map((a) => a.label!));
  sim.addIssue({ number: n, title: c.issue.title, body: c.issue.body, labels: labels.filter((l) => !humanChanged.has(l)), assignees: setup.assignee ? [setup.assignee] : [], user: c.event === "issues.opened" || !c.event ? actor : "requester-demo" });

  const seed: Record<number, string> = {};
  const add = (issue: number, line: string) => (seed[issue] = (seed[issue] ?? "") + line + "\n");
  for (const a of setup.bot_actions ?? []) {
    if (a.type === "add_label" && a.label) {
      const changes: { entity: string; after: Json }[] = [{ entity: `label:${n}:${a.label}`, after: { present: true, by: "bot" } }];
      if (a.comment_id) {
        sim.addComment(n, "The issue desk flagged a possible duplicate of another issue.", sim.botLogin, a.comment_id);
        changes.push({ entity: `comment:${n}:${a.comment_id}`, after: { comment_id: a.comment_id, state: "posted" } });
      }
      add(n, seedEvent(a.id, changes, `add label ${a.label}`));
    }
  }
  for (const p of setup.pending_proposals ?? []) {
    const effects: Json = p.type === "close_issue" ? [{ op: "close", issue: p.issue_number }] : [];
    add(p.issue_number, seedEvent(`seed-${p.id}`, [{ entity: `proposal:${p.id}`, after: { id: p.id, issue: p.issue_number, kind: p.type, effects, reason: "seeded proposal", status: "pending", created_at: "2026-11-28T08:00:00.000Z" } }], `proposal ${p.id}`));
  }

  const [name, action] = (c.event ?? "issues.opened").split(".") as ["issues" | "issue_comment", string];
  const eventId = c.delivery?.id ?? `evt-${c.id ?? "replay"}`;
  if (name === "issue_comment") sim.addComment(n, c.comment ?? "", actor, `cmt-${eventId}`);
  const event: DeskEvent = {
    event_id: eventId, name, action, actor, issue_number: n, at: opts.at ?? REPLAY_AT,
    ...(name === "issue_comment" ? { comment: { id: `cmt-${eventId}`, body: c.comment ?? "" } } : {}),
  };
  const store = opts.store ?? new MemoryStore(seed);
  const port = new RestGithub({ repo: sim.repo, token: "sim-token", fetchImpl: sim.fetch });
  return { sim, store, desk: new Desk({ config, port, store, botLogin: sim.botLogin }), event, issueNumber: n };
}
