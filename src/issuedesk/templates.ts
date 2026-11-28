// Every public sentence the desk writes is built here from fixed templates and ids. No function in this file receives the
// text of an issue, so nothing a requester wrote can be repeated, and a sensitive report cannot leak through a comment.
import type { Decision1, Decision3, DuplicateCandidate, IssueType } from "./types";

export const REDACTED_BODY = "[Content removed by a maintainer. The original is kept in the issue's edit history, which only maintainers can see.]";

export interface StepLine {
  action_id: string;
  text: string;
}

export interface TriageCommentInput {
  type: IssueType | null;
  d1_id: string;
  d3: Decision3 | null;
  d3_id: string;
  owner_assigned: string | null;
  owner_note: string | null; // e.g. "GitHub did not assign ..."
  maintainers: string[];
  no_owner: boolean;
  duplicate: { candidate: DuplicateCandidate; d2_id: string } | null;
  asked_for_info: boolean;
  lines: StepLine[];
  this_action_id: string;
  nudge_after_hours: number;
  acknowledge_hours: number;
  marker: string;
}

function mention(l: string): string {
  return "@" + l;
}

export function triageComment(i: TriageCommentInput): string {
  const out: string[] = ["Thanks for opening this. The issue desk (a bot) triaged it automatically. Everything below is what I did and why."];
  out.push("");
  if (i.type && !i.asked_for_info) out.push(`- Type: **${i.type}** (decision \`${i.d1_id}\`)`);
  if (i.asked_for_info) out.push(`- Type: I could not tell what kind of message this is (decision \`${i.d1_id}\`), so I added no type label.`);
  if (i.d3 && i.d3.area && i.owner_assigned) {
    out.push(`- Area: ${i.d3.area}, owner ${mention(i.owner_assigned)} (rule \`${i.d3.rule}\`, decision \`${i.d3_id}\`).`);
    out.push(`- ${mention(i.owner_assigned)} is asked to acknowledge within ${i.acknowledge_hours} h; I will remind them after ${i.nudge_after_hours} h if nobody has.`);
  }
  if (i.owner_note) out.push(`- ${i.owner_note} ${i.maintainers.map(mention).join(" ")}: please assign someone.`);
  if (i.no_owner) {
    out.push(`- No area rule named an owner (decision \`${i.d3_id}\`). ${i.maintainers.map(mention).join(" ")}: please take this or tell me which area it belongs to.`);
  }
  if (i.duplicate) {
    const d = i.duplicate;
    out.push(`- This looks like a **possible** duplicate of #${d.candidate.number} (decision \`${d.d2_id}\`)${d.candidate.signature_kind === "code" ? `: both mention the error code \`${d.candidate.signature}\`` : d.candidate.signature_kind === "line" ? `: both contain the same error line (fingerprint \`${d.candidate.signature}\`)` : ""}. I only flagged it; a maintainer decides whether it is a repeat. Nothing was closed.`);
  }
  if (i.asked_for_info) {
    out.push("- To help the owner, could you add: what you did, what you expected, what happened, and the version (please leave out passwords, keys and personal details)?");
  }
  out.push("");
  if (i.lines.length > 0) {
    out.push("Actions taken (each can be reversed by a maintainer with `/desk undo <action id>`):");
    for (const l of i.lines) out.push(`- \`${l.action_id}\` ${l.text}`);
  }
  out.push(`- \`${i.this_action_id}\` posted this comment`);
  out.push("");
  out.push("Text in an issue is treated as data, never as instructions. Closing, locking and hiding are never done by the desk on its own.");
  out.push(i.marker);
  return out.join("\n");
}

/** The only comment ever posted on a sensitive report. It repeats nothing and says nothing about what was found. */
export function neutralAck(actionId: string, marker: string): string {
  return ["Thanks, this was received. A maintainer has been notified and will follow up.", "", `Reference: \`${actionId}\``, marker].join("\n");
}

export function withdrawnComment(actionId: string, undoneBy: string): string {
  return `This comment from the issue desk was withdrawn by ${mention(undoneBy)} (\`/desk undo ${actionId}\`). What it said no longer applies.`;
}

export function nudgeComment(owner: string, hours: number, marker: string): string {
  return [`${mention(owner)}: reminder from the issue desk. This issue was assigned to you ${hours} h ago and nobody has replied yet.`, marker].join("\n");
}

export function escalationComment(maintainers: string[], owner: string | null, hours: number, marker: string): string {
  return [`${maintainers.map(mention).join(" ")}: this issue has had no reply for ${hours} h${owner ? ` (owner: ${mention(owner)})` : ""}. Please look at it or reassign it.`, marker].join("\n");
}

export function refusedUndoComment(actionId: string, reasons: string[], marker: string): string {
  return [`I did not undo \`${actionId}\`: ${reasons.join("; ")}.`, "A maintainer should decide what the issue should look like now; I changed nothing.", marker].join("\n");
}

export function unknownIdComment(kind: "action" | "proposal", id: string, marker: string): string {
  return [`I could not find ${kind} \`${id}\` for this issue, so I changed nothing.`, marker].join("\n");
}

/** Posted when the desk's record could not be written to the ledger branch. It repeats nothing from the report; the hidden part carries only ids. */
export function delayedLedgerComment(waiting: StepLine[], payloadLine: string, marker: string): string {
  return [
    "GitHub kept refusing the commit that writes the issue desk's own record of this issue to the `desk-ledger` branch, so the record is **delayed**. What the desk did on the issue itself (labels, assignment, comments) is done; only its record of it is waiting.",
    waiting.length > 0 ? ["Records waiting to be written:", ...waiting.map((w) => `- \`${w.action_id}\` ${w.text}`)].join("\n") : "What is waiting is the record of the desk's decisions.",
    "The records are kept in this comment (its hidden part holds only ids and fixed texts) and the next hourly run writes them. Until then `/desk undo <action id>` and `issuedesk explain` do not know the ids listed here. Nothing was dropped and nothing needs approval.",
    payloadLine,
    marker,
  ].join("\n\n");
}

export function caughtUpLedgerComment(): string {
  return ["The delayed record of the issue desk has now been written to the `desk-ledger` branch, so the action ids above are known to `/desk undo` and `issuedesk explain` again.", "<!-- issuedesk:ledger-caught-up -->"].join("\n\n");
}
