// The REST client: fetch only, token and repository from environment variables, every request has a time limit.
import { withDeadline } from "../core";
import { GithubHttpError, GithubTransientError, type GithubPort, type RawComment, type RawIssue } from "./port";

export interface RestOptions {
  repo: string; // "owner/name"
  token: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  timeoutMs?: number;
}

interface ApiIssue {
  number: number;
  title: string;
  body: string | null;
  state: string;
  labels: (string | { name: string })[];
  assignees?: { login: string }[];
  user?: { login: string } | null;
  pull_request?: unknown;
  locked?: boolean;
}

function toRaw(i: ApiIssue): RawIssue {
  return {
    number: i.number,
    title: i.title,
    body: i.body ?? "",
    state: i.state === "closed" ? "closed" : "open",
    labels: i.labels.map((l) => (typeof l === "string" ? l : l.name)),
    assignees: (i.assignees ?? []).map((a) => a.login),
    user: i.user?.login ?? "",
    pull_request: i.pull_request !== undefined,
    locked: !!i.locked,
  };
}

export class RestGithub implements GithubPort {
  readonly repo: string;
  private readonly token: string;
  private readonly f: typeof fetch;
  private readonly base: string;
  private readonly timeoutMs: number;

  constructor(o: RestOptions) {
    this.repo = o.repo;
    this.token = o.token;
    this.f = o.fetchImpl ?? fetch;
    this.base = o.apiBase ?? "https://api.github.com";
    this.timeoutMs = o.timeoutMs ?? 10_000;
  }

  /** Reads GITHUB_TOKEN and GITHUB_REPOSITORY (both set by GitHub Actions). Nothing is read from files or arguments. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): RestGithub {
    const token = env.GITHUB_TOKEN;
    const repo = env.GITHUB_REPOSITORY;
    if (!token || !repo) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY must be set in the environment.");
    return new RestGithub({ token, repo, fetchImpl, apiBase: env.GITHUB_API_URL });
  }

  private async req(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; json: unknown }> {
    const url = `${this.base}/repos/${this.repo}${path}`;
    let res: Response;
    let text = "";
    try {
      [res, text] = await withDeadline(
        async (signal) => {
          const r = await this.f(url, {
            method,
            headers: {
              Authorization: `Bearer ${this.token}`,
              Accept: "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "issuedesk",
              ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal,
          });
          return [r, r.ok ? await r.text() : ""] as const;
        },
        this.timeoutMs,
        `GitHub ${method} ${path}`,
      );
    } catch (err) {
      // no answer, or an answer that broke off: neither says whether GitHub did the work
      throw new GithubTransientError(err instanceof Error ? err.message : String(err));
    }
    if (res.status >= 500 || res.status === 429) throw new GithubTransientError(`GitHub answered ${res.status} for ${method} ${path}`);
    if (!res.ok && !okStatuses.includes(res.status)) throw new GithubHttpError(res.status, `GitHub answered ${res.status} for ${method} ${path}`);
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json };
  }

  async getIssue(n: number): Promise<RawIssue> {
    return toRaw((await this.req("GET", `/issues/${n}`)).json as ApiIssue);
  }

  async listOpenIssues(): Promise<RawIssue[]> {
    const out: RawIssue[] = [];
    for (let page = 1; page <= 3; page++) {
      const items = (await this.req("GET", `/issues?state=open&per_page=100&page=${page}`)).json as ApiIssue[];
      out.push(...items.map(toRaw).filter((i) => !i.pull_request));
      if (items.length < 100) break;
    }
    return out;
  }

  async listComments(n: number): Promise<RawComment[]> {
    const items = (await this.req("GET", `/issues/${n}/comments?per_page=100`)).json as { id: number | string; body: string | null; user?: { login: string } | null; created_at: string }[];
    return items.map((c) => ({ id: String(c.id), body: c.body ?? "", user: c.user?.login ?? "", created_at: c.created_at }));
  }

  async addLabels(n: number, labels: string[]): Promise<void> {
    await this.req("POST", `/issues/${n}/labels`, { labels });
  }

  async removeLabel(n: number, label: string): Promise<void> {
    await this.req("DELETE", `/issues/${n}/labels/${encodeURIComponent(label)}`, undefined, [404]);
  }

  async addAssignees(n: number, logins: string[]): Promise<string[]> {
    const j = (await this.req("POST", `/issues/${n}/assignees`, { assignees: logins })).json as ApiIssue;
    return (j.assignees ?? []).map((a) => a.login);
  }

  async removeAssignees(n: number, logins: string[]): Promise<string[]> {
    const j = (await this.req("DELETE", `/issues/${n}/assignees`, { assignees: logins })).json as ApiIssue;
    return (j.assignees ?? []).map((a) => a.login);
  }

  async createComment(n: number, body: string): Promise<string> {
    const j = (await this.req("POST", `/issues/${n}/comments`, { body })).json as { id: number | string };
    return String(j.id);
  }

  async editComment(commentId: string, body: string): Promise<void> {
    await this.req("PATCH", `/issues/comments/${encodeURIComponent(commentId)}`, { body });
  }

  async updateIssue(n: number, patch: { state?: "open" | "closed"; state_reason?: string; body?: string }): Promise<void> {
    await this.req("PATCH", `/issues/${n}`, patch);
  }

  async lockIssue(n: number): Promise<void> {
    await this.req("PUT", `/issues/${n}/lock`, { lock_reason: "resolved" });
  }

  async getPermission(login: string): Promise<string> {
    try {
      const j = (await this.req("GET", `/collaborators/${encodeURIComponent(login)}/permission`)).json as { permission?: string } | null;
      return j?.permission ?? "none";
    } catch {
      return "none"; // not a collaborator, no access to ask, or GitHub unreachable: treated as no write permission
    }
  }
}
