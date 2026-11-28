// D3: who owns this? Rules over the areas table. The strongest rule's id is returned so the answer can be checked by reading it.
//
// Evidence has an order, and the order is general (it names no area and no project). A word counts for more or less
// depending on WHERE in the text it stands:
//   1. an area label already on the issue ................................... 3
//   2. a traceback / stack frame line (where the program itself says it failed):
//        a path of an area ................................................. 4
//        an area keyword (a file name such as cli.py contains the word cli) .. 3
//   3. a command line (a line with an option such as --config):
//        an area keyword that is itself an option ............................ 2
//        any other keyword or path, as in plain text ......................... 1 and 2
//   4. plain text: a path of an area ...................................... 2
//   5. plain text: a keyword .............................................. 1 (each distinct keyword once)
//   6. words inside a quoted argument of a command line ("my docs/quill.toml") are the reporter's own data, not a name for
//      the part of the project that failed: 0.5 each, and at most 0.5 per area.
// A rule that is found in several places counts once, at its strongest place. The same words in plain text keep the
// weights 3, 2 and 1 that the fixed cases were read with.
import { findPath, findPhrase, round3 } from "./text";
import type { AreaConfig, Decision3 } from "./types";

type Where = "frame" | "command" | "value" | "prose";
interface Segment {
  where: Where;
  text: string;
}

// a file name with an extension is required in the last two forms, so that "10:22:33: build started" (a time stamp) is not a frame
const FRAME = /^\s*(?:File "[^"\n]{1,300}", line \d+|at\s+\S[^\n]{0,300}\([^()\s]*\.\w{1,8}:\d+(?::\d+)?\)\s*$|[\w./\\-]{0,300}\w\.\w{1,8}:\d+(?::\d+)?:\s)/;
const FLAG = /(?:^|\s)--?[A-Za-z][\w-]*/;
const QUOTED = /"[^"\n]{1,300}"|'[^'\n]{1,300}'/g;

/** Splits the text by line into frame lines, command lines (with their quoted arguments set apart) and plain text. */
export function segments(text: string): Segment[] {
  const out: Segment[] = [];
  const prose: string[] = [];
  const flush = () => {
    if (prose.length) out.push({ where: "prose", text: prose.splice(0).join("\n") });
  };
  for (const line of text.split(/\r?\n/)) {
    if (FRAME.test(line)) {
      flush();
      out.push({ where: "frame", text: line });
    } else if (FLAG.test(line) && line.length <= 2000) {
      flush();
      const values = line.match(QUOTED) ?? [];
      out.push({ where: "command", text: line.replace(QUOTED, " ") });
      for (const v of values) out.push({ where: "value", text: v.slice(1, -1) });
    } else prose.push(line);
  }
  flush();
  return out;
}

const PATH_W: Record<Where, number> = { frame: 4, command: 2, prose: 2, value: 0.5 };
function keywordWeight(where: Where, keyword: string): number {
  if (where === "frame") return 3;
  if (where === "command") return keyword.startsWith("-") ? 2 : 1;
  return where === "value" ? 0.5 : 1;
}

export function routeOwner(title: string, body: string, labelNames: string[], areas: AreaConfig[]): Decision3 {
  const segs = [...segments(title), ...segments(body)];
  const per: { area: AreaConfig; score: number; rules: { id: string; w: number }[] }[] = [];
  for (const area of areas) {
    const rules: { id: string; w: number }[] = [];
    if (labelNames.includes(area.label)) rules.push({ id: `label:${area.label}`, w: 3 });
    const best = (id: string, weight: (w: Where) => number, hit: (t: string) => boolean) => {
      let w = 0;
      for (const s of segs) if (weight(s.where) > w && hit(s.text)) w = weight(s.where);
      if (w > 0) rules.push({ id, w });
    };
    for (const g of area.paths) best(`path:${area.id}:${g}`, (x) => PATH_W[x], (t) => !!findPath(t, g));
    for (const k of area.keywords) best(`keyword:${area.id}:${k}`, (x) => keywordWeight(x, k), (t) => !!findPhrase(t, k));
    // what is only found inside quoted arguments adds at most 0.5 to an area, however many words match
    const valueOnly = rules.filter((r) => r.w === 0.5);
    const score = rules.filter((r) => r.w !== 0.5).reduce((s, r) => s + r.w, 0) + Math.min(0.5, valueOnly.reduce((s, r) => s + r.w, 0));
    per.push({ area, score, rules });
  }
  per.sort((a, b) => b.score - a.score);
  const top = per[0];
  const second = per[1]?.score ?? 0;
  if (!top || top.score === 0) return { owner: null, area: null, rule: "none-matched", rules: [], confidence: 1 };
  if (top.score === second) {
    return { owner: null, area: null, rule: "tie-between-areas", rules: [top.area.id, per[1]!.area.id].map((a) => `tie:${a}`), confidence: 0.3 };
  }
  const ordered = [...top.rules].sort((a, b) => b.w - a.w);
  return { owner: top.area.owner, area: top.area.id, rule: ordered[0]!.id, rules: ordered.map((r) => r.id), confidence: round3(top.score / (top.score + second + 0.5)) };
}
