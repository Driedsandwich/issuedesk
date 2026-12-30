// An effect is one GitHub write, described as data so it can be checked against the live issue before it is tried,
// verified after a failure, and kept in the pending list across runs. Nothing here decides anything.
import type { Json } from "../core";
import { GithubHttpError, GithubTransientError, type GithubPort } from "../github/port";

export type Effect =
  | { op: "add_label"; issue: number; label: string }
  | { op: "remove_label"; issue: number; label: string }
  | { op: "assign"; issue: number; login: string }
  | { op: "unassign"; issue: number; login: string }
  | { op: "comment"; issue: number; body: string; marker: string }
  | { op: "edit_comment"; issue: number; comment_id: string; body: string }
  | { op: "close"; issue: number }
  | { op: "lock"; issue: number }
  | { op: "redact_body"; issue: number; body: string };

export type EffectOutcome =
  | { status: "done"; detail: Record<string, Json> }
  | { status: "already"; detail: Record<string, Json> } // the live issue already looks the way the effect wants
  | { status: "not_applied"; detail: Record<string, Json>; reason: string } // GitHub answered but did not do it (e.g. assignee dropped)
  | { status: "pending"; reason: string; transient: boolean };

export function markerFor(key: string): string {
  return `<!-- issuedesk:${key} -->`;
}

/** Reads the live issue and says whether the effect is already in place. */
export async function verifyEffect(port: GithubPort, e: Effect): Promise<{ present: boolean; detail: Record<string, Json> }> {
  switch (e.op) {
    case "add_label":
      return { present: (await port.getIssue(e.issue)).labels.includes(e.label), detail: {} };
    case "remove_label":
      return { present: !(await port.getIssue(e.issue)).labels.includes(e.label), detail: {} };
    case "assign":
      return { present: (await port.getIssue(e.issue)).assignees.includes(e.login), detail: {} };
    case "unassign":
      return { present: !(await port.getIssue(e.issue)).assignees.includes(e.login), detail: {} };
    case "comment": {
      const hit = (await port.listComments(e.issue)).find((c) => c.body.includes(e.marker));
      return { present: !!hit, detail: hit ? { comment_id: hit.id } : {} };
    }
    case "edit_comment": {
      const hit = (await port.listComments(e.issue)).find((c) => c.id === e.comment_id);
      return { present: !!hit && hit.body === e.body, detail: { comment_id: e.comment_id } };
    }
    case "close":
      return { present: (await port.getIssue(e.issue)).state === "closed", detail: {} };
    case "lock":
      return { present: (await port.getIssue(e.issue)).locked, detail: {} };
    case "redact_body":
      return { present: (await port.getIssue(e.issue)).body === e.body, detail: {} };
  }
}

async function perform(port: GithubPort, e: Effect): Promise<Record<string, Json>> {
  switch (e.op) {
    case "add_label":
      await port.addLabels(e.issue, [e.label]);
      return {};
    case "remove_label":
      await port.removeLabel(e.issue, e.label);
      return {};
    case "assign": {
      const now = await port.addAssignees(e.issue, [e.login]);
      return { assignees: now };
    }
    case "unassign":
      await port.removeAssignees(e.issue, [e.login]);
      return {};
    case "comment":
      return { comment_id: await port.createComment(e.issue, e.body) };
    case "edit_comment":
      await port.editComment(e.comment_id, e.body);
      return { comment_id: e.comment_id };
    case "close":
      await port.updateIssue(e.issue, { state: "closed", state_reason: "not_planned" });
      return {};
    case "lock":
      await port.lockIssue(e.issue);
      return {};
    case "redact_body":
      await port.updateIssue(e.issue, { body: e.body });
      return {};
  }
}

/**
 * Check first, write once, and after any failure read the live state again before trying a second time.
 * A time-out does not say whether GitHub did the write, so "did it happen?" is always answered by reading.
 */
export async function runEffect(port: GithubPort, e: Effect): Promise<EffectOutcome> {
  try {
    const pre = await verifyEffect(port, e);
    if (pre.present) return { status: "already", detail: pre.detail };
  } catch (err) {
    return { status: "pending", reason: "could not read the live issue: " + msg(err), transient: err instanceof GithubTransientError };
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const detail = await perform(port, e);
      if (e.op === "assign") {
        const list = (detail.assignees as string[] | undefined) ?? [];
        if (!list.includes(e.login)) return { status: "not_applied", detail, reason: `GitHub did not assign ${e.login} (not assignable in this repository)` };
      }
      return { status: "done", detail };
    } catch (err) {
      if (err instanceof GithubHttpError) return { status: "pending", reason: msg(err), transient: false };
      try {
        const post = await verifyEffect(port, e).catch((readError) => {
          // A brief outage may have ended. Retry the read before considering a second comment.
          if (e.op === "comment" && attempt === 1) return verifyEffect(port, e);
          throw readError;
        });
        if (post.present) return { status: "done", detail: post.detail };
      } catch {
        // A second POST could duplicate the comment. Leave it for a run that can check the marker.
        if (e.op === "comment") return { status: "pending", reason: msg(err), transient: true };
      }
      if (attempt === 2) return { status: "pending", reason: msg(err), transient: true };
    }
  }
  return { status: "pending", reason: "unreachable", transient: true };
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
