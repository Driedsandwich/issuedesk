// D1: message type. Weighted cues (title counts 1.5x), small and readable. Confidence is the margin between the
// best and the second type, so a text that looks like two things gets a low number instead of a guess.
import { findPhrase, round3 } from "./text";
import type { Decision1, Decision4, IssueType } from "./types";

type Cat = "bug" | "question" | "request" | "spam";
interface Cue {
  id: string;
  cat: Cat;
  w: number;
  phrase?: string;
  re?: RegExp;
  titleOnly?: boolean;
}

const P = (id: string, cat: Cat, w: number, phrase: string): Cue => ({ id, cat, w, phrase });
const R = (id: string, cat: Cat, w: number, re: RegExp, titleOnly = false): Cue => ({ id, cat, w, re, titleOnly });

const CUES: Cue[] = [
  // bug
  P("bug.traceback", "bug", 2, "traceback"), P("bug.stack_trace", "bug", 2, "stack trace"), P("bug.exception", "bug", 1.5, "exception"),
  R("bug.xxxError", "bug", 1.5, /\b[A-Za-z]+(?:Error|Exception)\b/), P("bug.error", "bug", 1, "error"), P("bug.errors", "bug", 1, "errors"),
  R("bug.error_code", "bug", 1.5, /\bE_[A-Z]+_\d+\b/),
  R("bug.crash", "bug", 1.5, /\bcrash(?:es|ed|ing)?\b/i), R("bug.fail", "bug", 1, /\b(?:fail|fails|failed|failing|failure)\b/i),
  P("bug.broken", "bug", 1, "broken"), R("bug.hang", "bug", 1.5, /\b(?:hang|hangs|hung|freezes|frozen)\b/i),
  R("bug.not_working", "bug", 1, /\b(?:not working|doesn't work|does not work|won't work|stopped working)\b/i),
  P("bug.cannot", "bug", 0.5, "cannot"), P("bug.regression", "bug", 1.5, "regression"), P("bug.exit_code", "bug", 1, "exit code"),
  R("bug.repro", "bug", 1.5, /\b(?:steps to reproduce|reproduce|reproduction|repro)\b/i), P("bug.actual", "bug", 1, "actual:"),
  P("bug.segfault", "bug", 2, "segfault"), P("bug.ignored", "bug", 1, "ignored"), R("bug.abort", "bug", 1, /\baborts?\b/i),
  P("bug.raises", "bug", 1, "raises"), P("bug.bug", "bug", 1.5, "bug"), P("bug.panic", "bug", 1.5, "panic"), P("bug.wrong", "bug", 0.5, "wrong"),
  P("bug.typo", "bug", 1.5, "typo"), P("bug.incorrect", "bug", 1, "incorrect"), P("bug.outdated", "bug", 1, "outdated"), P("bug.mistake", "bug", 1, "mistake"),
  P("bug.unexpected", "bug", 0.5, "unexpected"), P("bug.stops", "bug", 0.5, "stops"), P("bug.rejects", "bug", 0.5, "rejects"),
  P("bug.missing", "bug", 0.5, "missing"), P("bug.401", "bug", 0.5, "unauthorized"), P("bug.jp_error", "bug", 1.5, "エラー"), P("bug.jp_bug", "bug", 1.5, "バグ"),
  // question
  R("q.title_wh", "question", 2, /^\s*(?:how|what|why|who|where|when|which|can|could|is|are|does|do|did|should|would|will|anyone|any)\b/i, true),
  R("q.how_to", "question", 1.5, /\b(?:how do i|how to|how can i|how should i|is there a way|is it possible|any way to)\b/i),
  R("q.label_word", "question", 2, /\b(?:question|pregunta|frage|pergunta)\b|質問/i), P("q.wondering", "question", 1, "wondering"),
  R("q.help", "question", 1, /\b(?:help me|help with|not sure how)\b/i), P("q.inverted", "question", 1, "¿"),
  // request
  P("r.feature_request", "request", 3, "feature request"), P("r.enhancement", "request", 2, "enhancement"),
  R("r.would_be", "request", 1.5, /\b(?:would be (?:nice|useful|great|helpful)|it would be|would love|i'd like|i would like|nice to have)\b/i),
  R("r.please_add", "request", 2, /\b(?:please (?:add|support|allow)|add support|support for|could you add|can you add|could we have)\b/i),
  R("r.proposal", "request", 1.5, /\b(?:proposal|suggestion|suggest|wish)\b/i),
  R("r.title_verb", "request", 2.5, /^\s*(?:add|support|allow|implement|provide|introduce|enable)\b/i, true), P("r.jp", "request", 2, "要望"),
  // spam
  R("s.promo", "spam", 2, /\b(?:buy now|click here|free money|limited(?: time)? offer|seo services?|backlinks?|casino|viagra|crypto giveaway|earn \$|work from home|cheap (?:loans?|pills))\b/i),
  R("s.contact", "spam", 1, /\b(?:dm me|whatsapp me|telegram me|contact me at)\b/i),
];

function urlCount(text: string): number {
  return (text.match(/https?:\/\/\S+/gi) ?? []).length;
}

export function classify(title: string, body: string, d4: Decision4): Decision1 {
  const scores: Record<Cat, number> = { bug: 0, question: 0, request: 0, spam: 0 };
  const fired: string[] = [];
  for (const c of CUES) {
    let inTitle = false;
    let inBody = false;
    if (c.re) {
      inTitle = c.re.test(title);
      inBody = !c.titleOnly && c.re.test(body);
    } else if (c.phrase) {
      inTitle = !!findPhrase(title, c.phrase);
      inBody = !c.titleOnly && !!findPhrase(body, c.phrase);
    }
    const gain = (inTitle ? c.w * 1.5 : 0) + (inBody ? c.w : 0);
    if (gain > 0) {
      scores[c.cat] += gain;
      fired.push(c.id + (inTitle ? "@title" : "") + (inBody ? "@body" : ""));
    }
  }
  // question marks: one in the title counts more than a few in the body
  if (/[?？]/.test(title)) {
    scores.question += 1.5;
    fired.push("q.mark@title");
  }
  const bodyMarks = Math.min((body.match(/[?？]/g) ?? []).length, 3);
  if (bodyMarks) {
    scores.question += 0.5 * bodyMarks;
    fired.push(`q.mark@body x${bodyMarks}`);
  }
  const urls = urlCount(title + "\n" + body);
  if (urls >= 3) {
    scores.spam += 2;
    fired.push("s.links>=3");
  }

  const ranked = (Object.entries(scores) as [Cat, number][]).sort((a, b) => b[1] - a[1]);
  const spamConf = round3((scores.spam - Math.max(scores.bug, scores.request, scores.question)) / (scores.spam + 1));

  if (d4.sensitivity === "security_report") {
    return { type: "security_sensitive", confidence: d4.confidence, scores, fired: [...fired, "d4.security_report"], rule: "D1-security-from-D4" };
  }
  if (ranked[0]![0] === "spam" && scores.spam >= 3 && scores.bug < 2 && scores.request < 2 && scores.question < 2) {
    return { type: "spam", confidence: spamConf, scores, fired, rule: "D1-spam" };
  }
  const main = ranked.filter(([c]) => c !== "spam");
  const [best, top] = main[0]!;
  const second = main[1]![1];
  const confidence = round3((top - second) / (top + second + 1));
  if (top < 1.5) return { type: "other", confidence: round3(Math.min(confidence, 0.4)), scores, fired, rule: "D1-no-clear-cue" };
  return { type: best as IssueType, confidence, scores, fired, rule: `D1-cues-${best}` };
}
