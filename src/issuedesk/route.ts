// D3: who owns this? Rules over the areas table. Evidence: an area label already on the issue (3), a path named in the
// text (2), a keyword (1 each, distinct). The strongest rule's id is returned so the answer can be checked by reading it.
import { findPath, findPhrase, round3 } from "./text";
import type { AreaConfig, Decision3 } from "./types";

export function routeOwner(title: string, body: string, labelNames: string[], areas: AreaConfig[]): Decision3 {
  const text = `${title}\n${body}`;
  const per: { area: AreaConfig; score: number; rules: { id: string; w: number }[] }[] = [];
  for (const area of areas) {
    const rules: { id: string; w: number }[] = [];
    if (labelNames.includes(area.label)) rules.push({ id: `label:${area.label}`, w: 3 });
    for (const g of area.paths) if (findPath(text, g)) rules.push({ id: `path:${area.id}:${g}`, w: 2 });
    for (const k of area.keywords) if (findPhrase(text, k)) rules.push({ id: `keyword:${area.id}:${k}`, w: 1 });
    per.push({ area, score: rules.reduce((s, r) => s + r.w, 0), rules });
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
