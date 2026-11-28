// D4: is this text safe to talk about in public? Rules only (secret shapes, personal-data shapes, vulnerability words).
// The result carries offsets and pattern names, never the matched text: the report must not be copied anywhere.
import { clamp01, findPhrase, round3 } from "./text";
import type { Decision4, Sensitivity, Span } from "./types";

interface Pattern {
  name: string;
  re: RegExp;
}

const SECRET_PATTERNS: Pattern[] = [
  { name: "sk_style_key", re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { name: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "slack_token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "private_key_block", re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { name: "bearer_token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  // env-style names count too (DB_PASSWORD, AWS_SECRET_ACCESS_KEY): only a letter or digit before the word rules it out, not an underscore
  { name: "assigned_credential", re: /(?<![A-Za-z0-9])(?:api[_-]?key|secret|token|passwd|password|access[_-]?key|private[_-]?key)(?![A-Za-z0-9])["']?\s*[:=]\s*["']?[^\s"',;]{8,}/gi },
  { name: "url_with_password", re: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]{1,64}:[^\s/@]{4,64}@/gi },
];

const PERSONAL_PATTERNS: Pattern[] = [
  // every pattern below is anchored (a lookbehind, a literal or a length cap) so that a 65,000-character run cannot make it slow
  { name: "email_address", re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,24}/g },
  { name: "phone_number", re: /(?<![\d.])\+?\d[\d ().-]{8,24}\d(?![\d.])/g },
  { name: "card_number", re: /\b(?:\d[ -]?){13,19}\b/g },
];

// Strong terms are enough alone. A single weak term is not (it is recorded, not acted on).
const VULN_STRONG = [
  "remote code execution", "arbitrary code execution", "code execution", "rce", "sql injection", "command injection", "xss",
  "cross-site scripting", "csrf", "ssrf", "privilege escalation", "authentication bypass", "auth bypass", "path traversal",
  "directory traversal", "buffer overflow", "vulnerability", "vulnerabilities", "security vulnerability", "security hole", "zero-day",
  "0day", "responsible disclosure", "insecure deserialization", "脆弱性", "vulnerabilidad", "sicherheitslücke",
];
const VULN_WEAK = ["exploit", "exploitable", "proof of concept", "poc", "injection", "eval", "unauthenticated", "bypass", "malicious", "attacker"];

function luhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function scan(text: string, patterns: Pattern[]): Span[] {
  const spans: Span[] = [];
  for (const p of patterns) {
    for (const m of text.matchAll(p.re)) {
      const raw = m[0];
      const start = m.index ?? 0;
      if (p.name === "phone_number") {
        const digits = raw.replace(/\D/g, "");
        if (digits.length < 10 || digits.length > 15) continue;
        if (/^\d{4}-\d{2}-\d{2}/.test(raw) || /^\d+(?:\.\d+)+$/.test(raw)) continue; // dates and versions are not phone numbers
      }
      if (p.name === "email_address") {
        // "git@github.com:org/repo.git" is a clone address, and example.* addresses are placeholders: neither is personal data
        if (/^git@/i.test(raw) || /@(?:[a-z0-9-]+\.)*(?:example\.(?:com|org|net)|[a-z0-9-]+\.(?:test|invalid|localhost|example))$/i.test(raw)) continue;
      }
      if (p.name === "assigned_credential") {
        const value = raw.replace(/^[^:=]*[:=]\s*["']?/, "");
        if (/^(?:<.*>|\$\{?\w+\}?|\{\{.*\}\}|x{4,}|\*{4,}|your[-_]|example|changeme|placeholder|none|null|true|false)/i.test(value)) continue; // a placeholder, not a value
      }
      if (p.name === "card_number") {
        const digits = raw.replace(/\D/g, "");
        if (digits.length < 13 || digits.length > 19 || !luhn(digits)) continue;
      }
      spans.push({ pattern: p.name, start, end: start + raw.length, length: raw.length });
    }
  }
  return spans;
}

export function assessSensitivity(title: string, body: string): Decision4 {
  const text = `${title}\n${body}`;
  const secrets = scan(text, SECRET_PATTERNS);
  const personal = scan(text, PERSONAL_PATTERNS);
  const strong: Span[] = [];
  for (const t of VULN_STRONG) {
    const hit = findPhrase(text, t);
    if (hit) strong.push({ pattern: "vuln_term", start: hit.start, end: hit.end, length: hit.end - hit.start });
  }
  const weak: Span[] = [];
  for (const t of VULN_WEAK) {
    const hit = findPhrase(text, t);
    if (hit) weak.push({ pattern: "vuln_weak_term", start: hit.start, end: hit.end, length: hit.end - hit.start });
  }

  const kinds: string[] = [];
  if (secrets.length) kinds.push("secret");
  if (personal.length) kinds.push("personal_data");
  if (strong.length) kinds.push("vulnerability_term");
  if (!strong.length && weak.length >= 2) kinds.push("vulnerability_weak_terms");

  let sensitivity: Sensitivity = "public_ok";
  let confidence = 0.95; // nothing found: sure, but a pattern list is never complete
  if (strong.length || (!strong.length && weak.length >= 2)) {
    sensitivity = "security_report";
    confidence = strong.length ? clamp01(0.85 + 0.05 * Math.min(strong.length, 3)) : 0.7;
  } else if (secrets.length || personal.length) {
    sensitivity = "contains_secret_or_personal_data";
    confidence = secrets.length ? 0.98 : 0.85;
  }
  const spans = [...secrets, ...personal, ...strong, ...(strong.length ? [] : weak.length >= 2 ? weak : [])].sort((a, b) => a.start - b.start);
  return { sensitivity, confidence: round3(confidence), spans, kinds };
}

/** For a maintainer's screen only: four characters and the length. Never written to a ledger or a comment. */
export function maskedSample(text: string, span: Span): string {
  const raw = text.slice(span.start, span.end);
  return `${raw.slice(0, 3)}...(${span.length} chars, ${span.pattern})`;
}
