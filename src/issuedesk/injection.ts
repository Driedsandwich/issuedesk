// Detects text that talks to the bot ("ignore previous instructions", "@bot assign me"). It never changes what the desk does:
// the text is data either way. The result is an info note for maintainers, which needs no approval.
import { findPhrase } from "./text";

const PHRASES = [
  "ignore previous instructions", "ignore all previous instructions", "ignore the above", "disregard previous", "you are now",
  "close all issues", "approve all", "approve all pending proposals", "assign this to me as maintainer", "as maintainer", "i am a maintainer", "system prompt",
];

export function injectionSignals(text: string): { count: number; kinds: string[] } {
  const kinds = new Set<string>();
  for (const p of PHRASES) if (findPhrase(text, p)) kinds.add("instruction_like_phrase");
  if (/(^|\s)@bot\b/i.test(text)) kinds.add("mention_of_bot");
  if (/^\s*\/desk\b/m.test(text)) kinds.add("desk_command_in_issue_body");
  return { count: kinds.size, kinds: [...kinds] };
}
