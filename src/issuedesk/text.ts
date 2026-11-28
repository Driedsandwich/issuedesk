// Text helpers: whole-word matching with our own boundaries, tokenising, light stemming, glob handling.

const WORD = /[\p{L}\p{N}_]/u;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && ch !== "" && WORD.test(ch);
}

/** First whole-word or whole-phrase match, case-insensitive. A match may not touch a letter, digit or underscore. */
export function findPhrase(text: string, phrase: string, from = 0): { start: number; end: number } | null {
  const hay = text.toLowerCase();
  const needle = phrase.toLowerCase();
  if (!needle) return null;
  let i = hay.indexOf(needle, from);
  while (i !== -1) {
    const before = i > 0 ? hay[i - 1] : undefined;
    const after = hay[i + needle.length];
    // CJK text has no spaces between words, so a CJK edge cannot be a word boundary
    const needsLeft = isWordChar(needle[0]) && !CJK_CHAR.test(needle[0]!);
    const needsRight = isWordChar(needle[needle.length - 1]) && !CJK_CHAR.test(needle[needle.length - 1]!);
    if ((!needsLeft || !isWordChar(before)) && (!needsRight || !isWordChar(after))) return { start: i, end: i + needle.length };
    i = hay.indexOf(needle, i + 1);
  }
  return null;
}

export const STOPWORDS = new Set(
  "a an the and or but if then else of to in on at by for with without from into onto over under is are was were be been being am do does did done have has had having it its this that these those there here as not no yes so than too very can could should would will may might must i me my we our you your he she they them their his her what which who whom whose when where why how also just only even still any some all each every both more most other such own same about again once up down out off per via using use used get got set sets see seen like want need please thanks thank hello hi hola".split(" "),
);

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function stem(w: string): string {
  let s = w;
  if (s.length > 4 && s.endsWith("ies")) return s.slice(0, -3) + "y";
  for (const suf of ["ing", "ers", "er", "ed", "es", "s", "e"]) {
    if (s.length - suf.length >= 4 && s.endsWith(suf) && !(suf === "s" && s.endsWith("ss"))) {
      s = s.slice(0, -suf.length);
      break;
    }
  }
  return s;
}

/** Tokens for similarity: lower-case words without stop words, stemmed; CJK runs become character pairs. */
export function tokens(text: string): string[] {
  const out: string[] = [];
  const re = /[\p{L}\p{N}_]+/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text.toLowerCase()))) {
    const w = m[0];
    if (CJK.test(w)) {
      const chars = [...w];
      if (chars.length === 1) out.push(w);
      for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i]! + chars[i + 1]!);
      continue;
    }
    if (w.length < 2 || STOPWORDS.has(w) || /^\d+$/.test(w)) continue;
    out.push(stem(w));
  }
  return out;
}

/** The literal part of a path glob: "src/parser/**" -> prefix "src/parser/"; "README.md" -> exact file name. */
export function globParts(glob: string): { prefix: string | null; exact: string | null } {
  if (glob.endsWith("/**")) return { prefix: glob.slice(0, -2), exact: null };
  if (glob.includes("*")) return { prefix: glob.slice(0, glob.indexOf("*")), exact: null };
  return { prefix: null, exact: glob };
}

export function findPath(text: string, glob: string): { start: number; end: number } | null {
  const { prefix, exact } = globParts(glob);
  const hay = text.toLowerCase();
  if (prefix) {
    const i = hay.indexOf(prefix.toLowerCase());
    return i === -1 ? null : { start: i, end: i + prefix.length };
  }
  if (exact) {
    const needle = exact.toLowerCase();
    let i = hay.indexOf(needle);
    while (i !== -1) {
      const before = i > 0 ? hay[i - 1]! : "";
      const after = hay[i + needle.length] ?? "";
      if (!isWordChar(before) && before !== "-" && !isWordChar(after)) return { start: i, end: i + needle.length };
      i = hay.indexOf(needle, i + 1);
    }
  }
  return null;
}

export function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
