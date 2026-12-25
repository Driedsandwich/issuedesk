// Where the append-only ledger really lives. The ledger talks to this interface only.
//
// Contract:
//  - appendEvent adds ONE line to the end of the log and may fail or time out. When it fails the caller does not
//    know whether the line was written. So after any failure the caller must ask hasAction() before retrying.
//  - hasAction answers from the source of truth (the file, the repository), never from a local cache.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { withDeadline } from "./util";

export interface LedgerBackend {
  readonly name: string;
  readLog(): Promise<string>;
  appendEvent(line: string, commitMessage: string, actionId: string): Promise<void>;
  hasAction(actionId: string): Promise<boolean>;
}

function logHasAction(log: string, actionId: string): boolean {
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    try {
      if ((JSON.parse(line) as { id?: string }).id === actionId) return true;
    } catch {
      // a damaged line cannot confirm anything
    }
  }
  return false;
}

/** In-memory backend: used for --dry-run and tests. Nothing touches the disk. */
export class MemoryBackend implements LedgerBackend {
  readonly name = "memory";
  readonly commits: { message: string; actionId: string }[] = [];
  private text: string;
  constructor(initial = "") {
    this.text = initial;
  }
  async readLog(): Promise<string> {
    return this.text;
  }
  async appendEvent(line: string, commitMessage: string, actionId: string): Promise<void> {
    this.text += line + "\n";
    this.commits.push({ message: commitMessage, actionId });
  }
  async hasAction(actionId: string): Promise<boolean> {
    return logHasAction(this.text, actionId);
  }
}

/** Local file backend: one JSONL file. Append only. */
export class FileBackend implements LedgerBackend {
  readonly name: string;
  constructor(private readonly path: string) {
    this.name = `file:${path}`;
  }
  async readLog(): Promise<string> {
    return existsSync(this.path) ? readFileSync(this.path, "utf8") : "";
  }
  async appendEvent(line: string, _commitMessage?: string, _actionId?: string): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, line + "\n", "utf8");
  }
  async hasAction(actionId: string): Promise<boolean> {
    return logHasAction(await this.readLog(), actionId);
  }
}

export interface GitHubBackendOptions {
  repo: string; // "owner/name"
  path: string; // file path inside the repo, e.g. "ledger.jsonl"
  branch?: string;
  token: string; // read from the environment by fromEnv; never written anywhere
  timeoutMs?: number;
  apiBase?: string;
  userAgent?: string;
  fetchImpl?: typeof fetch;
  /** How many times a commit that lost a race (409/422) is made again after re-reading the file. Default 8. */
  conflictRetries?: number;
  /** No new attempt is started after this long since the first one, so a write never outlives the caller's own time limit. Default 20 s. */
  retryBudgetMs?: number;
  /** Waiting between attempts; replaceable so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
  /** A number in [0, 1) that spreads the waiting of writers that collided; replaceable for tests. */
  jitter?: () => number;
  /**
   * Shared by all backends of one process. After one commit gave up, the others try once more only (no long waits), so a
   * branch that refuses everything costs seconds in total and not the whole retry budget per write.
   */
  breaker?: { open: boolean };
}

export class GitHubConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubConflictError";
  }
}

/**
 * GitHub backend: the ledger file is one file in a repository; every applied action is one commit whose message
 * carries the action id. Uses the REST "contents" API (GET to read the file and its sha, PUT to commit).
 * A stale sha, or another commit landing on the same branch first (any file: the head of the branch moved), makes GitHub
 * answer 409 or 422. Nothing was written then, so the commit is made again: the file is read again (new sha, new text), the
 * line is appended to what is there now, and the waiting grows with a random spread so that writers that collided do not
 * collide again. After the last attempt it is reported as GitHubConflictError; the ledger then leaves the action pending
 * and checks hasAction() before it tries again.
 */
export class GitHubBackend implements LedgerBackend {
  readonly name: string;
  private readonly o: Required<Omit<GitHubBackendOptions, "fetchImpl">> & { fetchImpl: typeof fetch };
  private static readonly BASE_WAIT_MS = 300;
  private static readonly MAX_WAIT_MS = 4_000;

  constructor(opts: GitHubBackendOptions) {
    this.o = {
      branch: "main",
      timeoutMs: 10_000,
      apiBase: "https://api.github.com",
      userAgent: "ledger-client",
      conflictRetries: 8,
      retryBudgetMs: 20_000,
      sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
      jitter: () => Math.random(),
      fetchImpl: opts.fetchImpl ?? fetch,
      // an option passed as undefined must not wipe out its default
      ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)),
    } as GitHubBackend["o"];
    this.name = `github:${opts.repo}/${opts.path}`;
  }

  /** Token and target come from environment variables only; the product names the variables. */
  static fromEnv(
    env: NodeJS.ProcessEnv,
    names: { token?: string; repo: string; path: string; branch: string; userAgent: string },
  ): GitHubBackend {
    const token = env[names.token ?? "GITHUB_TOKEN"];
    const repo = env[names.repo];
    if (!token || !repo) throw new Error(`GitHub backend needs ${names.token ?? "GITHUB_TOKEN"} and ${names.repo} (owner/name) in the environment.`);
    return new GitHubBackend({ token, repo, path: env[names.path] ?? "ledger.jsonl", branch: env[names.branch] ?? "main", userAgent: names.userAgent });
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.o.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": this.o.userAgent,
    };
  }

  private url(): string {
    const p = this.o.path.split("/").map(encodeURIComponent).join("/");
    return `${this.o.apiBase}/repos/${this.o.repo}/contents/${p}`;
  }

  private async getFile(): Promise<{ text: string; sha: string } | null> {
    return withDeadline(
      async (signal) => {
        const res = await this.o.fetchImpl(`${this.url()}?ref=${encodeURIComponent(this.o.branch)}`, { headers: this.headers(), signal });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`GitHub GET failed: ${res.status}`);
        const body = (await res.json()) as { content: string; sha: string };
        return { text: Buffer.from(body.content, "base64").toString("utf8"), sha: body.sha };
      },
      this.o.timeoutMs,
      "GitHub GET",
    );
  }

  async readLog(): Promise<string> {
    return (await this.getFile())?.text ?? "";
  }

  async appendEvent(line: string, commitMessage: string, _actionId?: string): Promise<void> {
    const started = Date.now();
    for (let attempt = 1; ; attempt++) {
      const current = await this.getFile(); // read again on every attempt: the sha and the text may have moved
      // the text read now may already hold this very event (another run finished the same pending write first): then it is done
      if (_actionId && current && logHasAction(current.text, _actionId)) return;
      const next = (current?.text ?? "") + line + "\n";
      const res = await withDeadline(
        (signal) => this.o.fetchImpl(this.url(), {
          method: "PUT",
          headers: { ...this.headers(), "Content-Type": "application/json" },
          signal,
          body: JSON.stringify({
            message: commitMessage,
            content: Buffer.from(next, "utf8").toString("base64"),
            branch: this.o.branch,
            ...(current ? { sha: current.sha } : {}),
          }),
        }),
        this.o.timeoutMs,
        "GitHub PUT",
      );
      if (res.ok) {
        if (this.o.breaker) this.o.breaker.open = false;
        return;
      }
      if (res.status !== 409 && res.status !== 422) throw new Error(`GitHub PUT failed: ${res.status}`);
      // 409/422: the commit was refused, nothing was written, so making it again cannot double it
      const wait = Math.round(Math.min(GitHubBackend.MAX_WAIT_MS, GitHubBackend.BASE_WAIT_MS * 2 ** (attempt - 1)) * (0.5 + 0.5 * this.o.jitter()));
      if (attempt > (this.o.breaker?.open ? 1 : this.o.conflictRetries) || Date.now() - started + wait > this.o.retryBudgetMs) {
        if (this.o.breaker) this.o.breaker.open = true;
        throw new GitHubConflictError(`GitHub rejected the commit (${res.status}); the file changed under us (gave up after ${attempt} attempt${attempt === 1 ? "" : "s"})`);
      }
      await this.o.sleep(wait);
    }
  }

  async hasAction(actionId: string): Promise<boolean> {
    return logHasAction(await this.readLog(), actionId);
  }
}
