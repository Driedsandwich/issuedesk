// Where the append-only ledger really lives. The ledger talks to this interface only.
//
// Contract:
//  - appendEvent adds ONE line to the end of the log and may fail or time out. When it fails the caller does not
//    know whether the line was written. So after any failure the caller must ask hasAction() before retrying.
//  - hasAction answers from the source of truth (the file, the repository), never from a local cache.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { withTimeout } from "./util";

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
 * A stale sha makes GitHub answer 409 or 422; that is reported as GitHubConflictError and the ledger leaves the
 * action pending, then checks hasAction() before it tries again.
 */
export class GitHubBackend implements LedgerBackend {
  readonly name: string;
  private readonly o: Required<Omit<GitHubBackendOptions, "fetchImpl">> & { fetchImpl: typeof fetch };

  constructor(opts: GitHubBackendOptions) {
    this.o = {
      branch: "main",
      timeoutMs: 10_000,
      apiBase: "https://api.github.com",
      userAgent: "ledger-client",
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
    const res = await withTimeout(
      this.o.fetchImpl(`${this.url()}?ref=${encodeURIComponent(this.o.branch)}`, { headers: this.headers() }),
      this.o.timeoutMs,
      "GitHub GET",
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub GET failed: ${res.status}`);
    const body = (await res.json()) as { content: string; sha: string };
    return { text: Buffer.from(body.content, "base64").toString("utf8"), sha: body.sha };
  }

  async readLog(): Promise<string> {
    return (await this.getFile())?.text ?? "";
  }

  async appendEvent(line: string, commitMessage: string, _actionId?: string): Promise<void> {
    const current = await this.getFile();
    const next = (current?.text ?? "") + line + "\n";
    const res = await withTimeout(
      this.o.fetchImpl(this.url(), {
        method: "PUT",
        headers: { ...this.headers(), "Content-Type": "application/json" },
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
    if (res.status === 409 || res.status === 422) throw new GitHubConflictError(`GitHub rejected the commit (${res.status}); the file changed under us`);
    if (!res.ok) throw new Error(`GitHub PUT failed: ${res.status}`);
  }

  async hasAction(actionId: string): Promise<boolean> {
    return logHasAction(await this.readLog(), actionId);
  }
}
