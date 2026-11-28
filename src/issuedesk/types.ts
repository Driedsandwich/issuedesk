// Types shared by the desk. Nothing here reads the network or the disk.

export type IssueType = "bug" | "question" | "request" | "security_sensitive" | "spam" | "other";
export type Sensitivity = "public_ok" | "contains_secret_or_personal_data" | "security_report";
export type Gate = "apply" | "ask_requester" | "escalate_to_maintainer" | "hold" | "refuse";
export type Impact = "low" | "medium" | "high";

export interface AreaConfig {
  id: string;
  label: string;
  paths: string[];
  keywords: string[];
  owner: string;
}

export interface AllowedAction {
  name: string;
  impact: Impact;
  automatic: boolean;
  note?: string;
}

export interface DeskConfig {
  project?: string;
  areas: AreaConfig[];
  labels: string[];
  sla_hours: { owner_acknowledge: number; first_human_response: number; nudge_owner_after: number };
  maintainers: { login: string; permission: string }[];
  allowed_actions: AllowedAction[];
}

/** One webhook-like event, reduced to what the desk needs. The issue text is read from the live issue, not from here. */
export interface DeskEvent {
  event_id: string; // stable across re-delivery (derived from the payload, not from the run)
  name: "issues" | "issue_comment";
  action: string; // opened | created | ...
  actor: string;
  actor_is_bot?: boolean;
  issue_number: number;
  comment?: { id: string; body: string };
  at: string;
}

export interface LiveLabel {
  name: string;
  by_human: boolean; // true unless the ledger says the desk added it
}

export interface IssueView {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: LiveLabel[];
  assignees: string[];
  author: string;
  is_pull_request: boolean;
}

export interface Decision1 {
  type: IssueType;
  confidence: number;
  scores: Record<string, number>;
  fired: string[];
  rule: string;
}

export interface Span {
  pattern: string;
  start: number;
  end: number;
  length: number;
}

export interface Decision4 {
  sensitivity: Sensitivity;
  confidence: number;
  spans: Span[]; // offsets only: the report's own text is never copied
  kinds: string[];
}

export interface DuplicateCandidate {
  number: number;
  score: number;
  /** An error code (E_NAME_123 form, safe to show) or, for a shared error line, only a short fingerprint of the line. */
  signature: string | null;
  signature_kind: "code" | "line" | null;
  kind: "signature" | "similarity";
}

export interface Decision2 {
  candidate: DuplicateCandidate | null;
  confidence: number; // margin between first and second candidate
  second_score: number;
  vetoed: number[]; // candidates removed because both issues name different error codes
  public_grade: boolean; // sure enough to be stated in public
}

export interface Decision3 {
  owner: string | null;
  area: string | null;
  rule: string | null; // id of the strongest matched rule
  rules: string[];
  confidence: number;
}
