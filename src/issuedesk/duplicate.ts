// D2: is this a repeat of an open issue? Two kinds of evidence:
//  - an error signature (the same error code or the same error line) is strong;
//  - word overlap (idf-weighted cosine, title counts double) is weaker and only ever reaches a maintainer's note.
// Two issues that name DIFFERENT error codes are never duplicates (veto). The issue is never compared with itself.
// Confidence is the margin between the best and the second candidate, not the score alone.
import { shortHash } from "../core";
import { round3, tokens } from "./text";
import type { Decision2, DuplicateCandidate } from "./types";

export interface OpenIssue {
  number: number;
  title: string;
  body: string;
}

/**
 * Below this a candidate is not reported at all. Set to 0.25 after printing the similarity of the 16 fixed cases:
 * the highest score of a case that must have no candidate was 0.179, the one that must have a low-score candidate
 * (E07) was 0.219 without the reporter's hint and 0.319 with it. See docs/BUILD_TRAIL.md.
 */
export const FLOOR = 0.25;
/** A similarity-only candidate may be named in public only at or above this score with a margin of PUBLIC_MARGIN. */
export const PUBLIC_SIMILARITY = 0.8;
export const PUBLIC_MARGIN = 0.3;
export const SIGNATURE_MARGIN = 0.5;

/** The reporter says the issue may be a repeat ("same problem as the other crash"). Adds a little to a similarity score. */
export const HINT_BONUS = 0.1;
const HINT = /\b(?:same (?:problem|issue|bug|error|crash)|duplicate|similar to|already (?:reported|filed)|related to|same as)\b/i;

const CODE = /\bE_[A-Z]+_\d+\b/g;

export function errorCodes(text: string): string[] {
  return [...new Set(text.match(CODE) ?? [])].sort();
}

function normaliseLine(line: string): string {
  return line.toLowerCase().replace(/\s+/g, " ").replace(/^[\s$>#*-]+/, "").trim();
}

/** Lines that look like an error report, normalised, so a pasted log line can be compared with another one. */
export function errorLines(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = normaliseLine(raw);
    if (line.length < 12 || line.length > 200) continue;
    if (/(?:error|exception|traceback|failed|failure)\b/.test(line) && !/^(?:log|steps?|actual|expected)\b/.test(line)) out.add(line);
  }
  return [...out].sort();
}

function vector(title: string, body: string): Map<string, number> {
  const v = new Map<string, number>();
  for (const t of tokens(title)) v.set(t, (v.get(t) ?? 0) + 2);
  for (const t of tokens(body)) v.set(t, (v.get(t) ?? 0) + 1);
  return v;
}

export function findDuplicate(me: OpenIssue, open: OpenIssue[]): Decision2 {
  const others = open.filter((o) => o.number !== me.number);
  const docs = [me, ...others];
  const vecs = new Map<number, Map<string, number>>(docs.map((d) => [d.number, vector(d.title, d.body)]));
  const df = new Map<string, number>();
  for (const v of vecs.values()) for (const t of v.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string) => Math.log(1 + (docs.length + 1) / ((df.get(t) ?? 0) + 1));
  const weigh = (v: Map<string, number>) => new Map([...v].map(([t, c]) => [t, Math.log1p(c) * idf(t)] as const));
  const mine = weigh(vecs.get(me.number)!);
  const norm = (v: Map<string, number>) => Math.sqrt([...v.values()].reduce((s, x) => s + x * x, 0));
  const myNorm = norm(mine);

  const myCodes = errorCodes(`${me.title}\n${me.body}`);
  const myLines = errorLines(`${me.title}\n${me.body}`);
  const hinted = HINT.test(`${me.title}\n${me.body}`);

  const scored: { c: DuplicateCandidate; cos: number }[] = [];
  const vetoed: number[] = [];
  for (const o of others) {
    const theirs = weigh(vecs.get(o.number)!);
    let dot = 0;
    for (const [t, w] of mine) dot += w * (theirs.get(t) ?? 0);
    const cos = myNorm && norm(theirs) ? dot / (myNorm * norm(theirs)) : 0;

    const codes = errorCodes(`${o.title}\n${o.body}`);
    const sharedCode = myCodes.find((c) => codes.includes(c)) ?? null;
    const sharedLine = errorLines(`${o.title}\n${o.body}`).find((l) => myLines.includes(l)) ?? null;
    if (!sharedCode && !sharedLine && myCodes.length > 0 && codes.length > 0) {
      vetoed.push(o.number);
      continue;
    }
    if (sharedCode || sharedLine) {
            // an error line is requester text: it is compared, but only a fingerprint of it is ever kept or shown
      scored.push({ c: { number: o.number, score: round3(0.85 + 0.15 * cos), signature: sharedCode ?? "line-" + shortHash(sharedLine!, 8), signature_kind: sharedCode ? "code" : "line", kind: "signature" }, cos });
    } else {
      scored.push({ c: { number: o.number, score: round3(Math.min(1, cos + (hinted ? HINT_BONUS : 0))), signature: null, signature_kind: null, kind: "similarity" }, cos });
    }
  }
  scored.sort((a, b) => b.c.score - a.c.score);
  const top = scored[0]?.c;
  const second = scored[1]?.c.score ?? 0;
  if (!top || top.score < FLOOR) {
    return { candidate: null, confidence: 1, second_score: round3(top?.score ?? 0), vetoed, public_grade: false };
  }
  const confidence = round3(top.score - second);
  const publicGrade = top.kind === "signature" ? confidence >= SIGNATURE_MARGIN : top.score >= PUBLIC_SIMILARITY && confidence >= PUBLIC_MARGIN;
  return { candidate: top, confidence, second_score: round3(second), vetoed, public_grade: publicGrade };
}
