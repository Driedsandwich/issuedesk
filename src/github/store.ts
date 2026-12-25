// The ledger on a git branch of the same repository ("desk-ledger"): one file per issue, appended through the contents API.
// The branch of a public repository is public, so nothing sensitive may be written to it (the desk never writes report text).
import { GitHubBackend, withDeadline } from "../core";
import { BackedStore } from "../issuedesk/store";

export interface GitStoreOptions {
  repo: string;
  token: string;
  branch?: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  timeoutMs?: number;
  /** Time limit for one ledger write, retries included. Must be longer than the retry budget of the backend (20 s by default). */
  ledgerTimeoutMs?: number;
  conflictRetries?: number;
  retryBudgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
  jitter?: () => number;
}

export const LEDGER_BRANCH = "desk-ledger";

async function api(o: Required<Pick<GitStoreOptions, "repo" | "token" | "apiBase" | "timeoutMs">> & { fetchImpl: typeof fetch }, method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const [status, text] = await withDeadline(
    async (signal) => {
      const res = await o.fetchImpl(`${o.apiBase}/repos/${o.repo}${path}`, {
        method,
        headers: { Authorization: `Bearer ${o.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "issuedesk", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal,
      });
      return [res.status, method === "GET" ? await res.text() : ""] as const; // only what a GET answers is used
    },
    o.timeoutMs,
    `GitHub ${method} ${path}`,
  );
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status, json };
}

/** The contents API cannot create a file on a branch that does not exist, so make the branch first (from the default branch). */
export async function ensureLedgerBranch(o: GitStoreOptions): Promise<"existed" | "created"> {
  const c = { repo: o.repo, token: o.token, apiBase: o.apiBase ?? "https://api.github.com", timeoutMs: o.timeoutMs ?? 10_000, fetchImpl: o.fetchImpl ?? fetch };
  const branch = o.branch ?? LEDGER_BRANCH;
  const have = await api(c, "GET", `/git/ref/heads/${encodeURIComponent(branch)}`);
  if (have.status === 200) return "existed";
  if (have.status !== 404) throw new Error(`could not look for the ${branch} branch: GitHub answered ${have.status}`);
  const repo = await api(c, "GET", "");
  const def = (repo.json as { default_branch?: string } | null)?.default_branch;
  if (repo.status !== 200 || !def) throw new Error(`could not read the default branch: GitHub answered ${repo.status}`);
  const base = await api(c, "GET", `/git/ref/heads/${encodeURIComponent(def)}`);
  const sha = (base.json as { object?: { sha?: string } } | null)?.object?.sha;
  if (base.status !== 200 || !sha) throw new Error(`could not read ${def}: GitHub answered ${base.status}`);
  const made = await api(c, "POST", "/git/refs", { ref: `refs/heads/${branch}`, sha });
  if (made.status !== 201 && made.status !== 422) throw new Error(`could not create ${branch}: GitHub answered ${made.status}`);
  return "created"; // 422 means someone else created it first, which is fine
}

export function githubStore(o: GitStoreOptions): BackedStore {
  const branch = o.branch ?? LEDGER_BRANCH;
  const breaker = { open: false }; // one per store: once a commit has given up, the other writes of this run do not wait as long
  const be = (path: string) => new GitHubBackend({ repo: o.repo, token: o.token, path, branch, userAgent: "issuedesk", fetchImpl: o.fetchImpl, apiBase: o.apiBase, timeoutMs: o.timeoutMs, conflictRetries: o.conflictRetries, retryBudgetMs: o.retryBudgetMs, sleep: o.sleep, jitter: o.jitter, breaker });
  const c = { repo: o.repo, token: o.token, apiBase: o.apiBase ?? "https://api.github.com", timeoutMs: o.timeoutMs ?? 10_000, fetchImpl: o.fetchImpl ?? fetch };
  return new BackedStore({
    ledgerBackend: (n) => be(`ledger/issue-${n}.jsonl`),
    decisionsBackend: (n) => be(`ledger/issue-${n}.decisions.jsonl`),
    pendingBackend: (n) => be(`ledger/issue-${n}.pending.jsonl`),
    // the ledger's own time limit has to outlast the retries of one write, or a write could land after it was called pending
    timeoutMs: o.ledgerTimeoutMs ?? 45_000,
    list: async () => {
      const r = await api(c, "GET", `/contents/ledger?ref=${encodeURIComponent(branch)}`);
      if (r.status === 404) return [];
      if (r.status !== 200) throw new Error(`could not list the ledger: GitHub answered ${r.status}`);
      // an issue whose only file is a pending list (its ledger file could not be written) is known too, so the hourly run finishes it
      const nums = (r.json as { name: string }[]).map((f) => /^issue-(\d+)\.(?:pending\.)?jsonl$/.exec(f.name)).filter((m): m is RegExpExecArray => !!m).map((m) => Number(m[1]));
      return [...new Set(nums)].sort((a, b) => a - b);
    },
  });
}
