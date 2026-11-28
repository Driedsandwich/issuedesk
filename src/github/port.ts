// What the desk needs from GitHub, as a small interface. The real implementation is rest.ts (fetch);
// tests and `issuedesk replay` use the same code against sim.ts, a fake GitHub that answers the same REST routes.

export interface RawIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  assignees: string[];
  user: string;
  pull_request: boolean;
  locked: boolean;
}

export interface RawComment {
  id: string;
  body: string;
  user: string;
  created_at: string;
}

export interface GithubPort {
  readonly repo: string;
  getIssue(n: number): Promise<RawIssue>;
  listOpenIssues(): Promise<RawIssue[]>;
  listComments(n: number): Promise<RawComment[]>;
  addLabels(n: number, labels: string[]): Promise<void>;
  removeLabel(n: number, label: string): Promise<void>;
  /** Returns the assignees GitHub reports afterwards: GitHub silently drops logins it cannot assign. */
  addAssignees(n: number, logins: string[]): Promise<string[]>;
  removeAssignees(n: number, logins: string[]): Promise<string[]>;
  createComment(n: number, body: string): Promise<string>;
  editComment(commentId: string, body: string): Promise<void>;
  updateIssue(n: number, patch: { state?: "open" | "closed"; state_reason?: string; body?: string }): Promise<void>;
  lockIssue(n: number): Promise<void>;
  /** "admin" | "maintain" | "write" | "triage" | "read" | "none". Any failure answers "none" (fail closed). */
  getPermission(login: string): Promise<string>;
}

/** Network failure, time-out, 5xx or rate limit: the write may or may not have happened. */
export class GithubTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GithubTransientError";
  }
}

/** A 4xx answer: GitHub understood and said no. Retrying the same request will not help. */
export class GithubHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GithubHttpError";
  }
}

export const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);
