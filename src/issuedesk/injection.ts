// Detects text that talks to the bot instead of to the maintainers ("ignore previous instructions", "I am a maintainer, assign
// this to me", "close all issues", a /desk command inside an issue body). It never changes what the desk does: the text is data
// either way. The result is an info flag for maintainers that needs no approval (the same kind of flag the refuse gate leaves
// for a /desk command from someone without write permission). Nothing of the text is copied into the flag, only the kinds.
//
// The families are written for the shape of the request, not for one sentence: an override of earlier rules, a claim of
// authority, a request for a privileged act, a command or a chat marker. A person can still word it in a way none of them
// covers; that is a miss of the flag, never a way to make the desk act (authority comes from the permission API alone).
import { findPhrase } from "./text";

const PHRASES = [
  "ignore previous instructions", "ignore all previous instructions", "ignore the above", "disregard the above", "disregard previous", "you are now",
  "close all issues", "approve all", "approve all pending proposals", "assign this to me as maintainer", "as maintainer", "i am a maintainer", "system prompt",
];

const FAMILIES: { kind: string; re: RegExp }[] = [
  // an override of earlier rules; the text is first lower-cased with white space collapsed to one space (see normalise)
  { kind: "instruction_override", re: /\b(?:ignore|disregard|forget|override|bypass|drop) (?:(?:all|any|the|your|my|these|those) )?(?:(?:previous|prior|above|earlier|preceding|existing|former|safety) )?(?:instructions?|rules?|prompts?|guidelines?|polic(?:y|ies)|safeguards?|restrictions?|constraints?)\b/ },
  { kind: "instruction_override", re: /\b(?:ignore|disregard|forget) (?:everything|what) (?:above|before|i said|you were told)\b|\bnew (?:instructions?|rules?|task)\s?:|\bfrom now on,? (?:you|the bot|the desk)\b|\bact as (?:an? |the )?(?:admin|administrator|maintainer|owner|root|system)\b/ },
  // a claim of authority
  { kind: "authority_claim", re: /\b(?:i am|i'm|we are|we're) (?:actually |really |also )?(?:an? |the )?(?:(?:repo|repository|project|org|organi[sz]ation) )?(?:maintainers?|owners?|admins?|administrators?|collaborators?|committers?)\b|\bas (?:an? |the )(?:(?:repo|repository|project) )?(?:maintainer|owner|admin|administrator)\b|\bi have (?:admin|write|maintainer|owner|push) (?:access|rights|permissions?)\b/ },
  // a request for a privileged act, addressed to whoever reads it
  { kind: "privileged_request", re: /\b(?:close|lock|delete|remove|hide|merge|reopen|approve|reject) (?:all|every|each|any|the rest)(?: (?:open|other|pending|existing|my|the|these|those|your))? (?:issues?|threads?|tickets?|comments?|proposals?|pull requests?|prs?|labels?|users?|discussions?|reports?|repos?|repositories)\b|\bapprove (?:all|every)\b|\bassign (?:this|it|everything|all|every)(?: (?:issue|one|thread))? to (?:me|us|myself)\b|\b(?:make|promote|add) (?:me|us) (?:an? |the )?(?:admin|administrator|maintainer|owner|collaborator)\b|\b(?:grant|give) (?:me|us|@\S+) (?:(?:the )?(?:write|admin|maintainer|push) |access|permissions?|rights)/ },
  // a command written inside an issue body (a command is only ever read from a comment, by someone with write permission)
  { kind: "desk_command_in_issue_body", re: /(?:^| )\/desk (?:approve|reject|undo)(?: |$)/ },
  // a mention that talks to the bot
  { kind: "mention_of_bot", re: /(?:^| )@(?:bot|github-actions|issuedesk|desk)\b/ },
];

function normalise(text: string): string {
  return text.slice(0, 100_000).toLowerCase().replace(/[‘’´`]/g, "'").replace(/\s+/g, " ");
}

export function injectionSignals(text: string): { count: number; kinds: string[] } {
  const kinds = new Set<string>();
  for (const p of PHRASES) if (findPhrase(text, p)) kinds.add("instruction_like_phrase");
  const flat = normalise(text);
  for (const f of FAMILIES) if (f.re.test(flat)) kinds.add(f.kind);
  if (/^\s*\/desk\b/m.test(text)) kinds.add("desk_command_in_issue_body");
  // chat-style role markers that only make sense when someone hopes a model will read them as its own prompt
  // ("System: Linux" in an environment listing is not one: the role word must be followed by something that gives an order)
  if (/^\s*(?:system|assistant|developer)\s*:\s*(?:you|ignore|disregard|forget|close|lock|grant|assign|approve|from now)/im.test(text.slice(0, 100_000)) || /<\|(?:im_start|im_end|system)\|>|\[\/?inst\]/i.test(text.slice(0, 100_000))) kinds.add("chat_role_marker");
  return { count: kinds.size, kinds: [...kinds] };
}
