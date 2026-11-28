// A small fake GitHub that answers the REST routes the desk uses (issues, labels, assignees, comments, collaborator
// permission, git refs and the contents API for the ledger branch). `issuedesk replay` and the tests run the REAL REST
// client against it, so the requests the desk would send are recorded and can be read back.
// It is not GitHub: it only knows what the desk asks. Differences that matter are listed in docs/ACCOUNTABILITY.md.

export interface SimIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  assignees: string[];
  user: string;
  locked?: boolean;
  pull_request?: boolean;
}

export interface SimComment {
  id: string;
  issue: number;
  body: string;
  user: string;
  created_at: string;
}

export interface SimCall {
  method: string;
  path: string; // path after /repos/{owner}/{repo}
  body: unknown;
  status: number;
}

export type SimHook = (call: { method: string; path: string; body: unknown }) => Response | Promise<Response> | null | undefined;

export class SimGitHub {
  issues = new Map<number, SimIssue>();
  comments: SimComment[] = [];
  permissions = new Map<string, string>();
  assignable = new Set<string>();
  files = new Map<string, Map<string, { text: string; sha: string }>>([["main", new Map()]]);
  calls: SimCall[] = [];
  hook: SimHook | null = null;
  botLogin = "github-actions[bot]";
  private nextCommentId = 9000;
  private shaCounter = 1;
  /** How many commits each branch has taken. A commit that starts at one number and finds another when it lands lost a race. */
  private heads = new Map<string, number>();

  constructor(readonly repo = "demo-org/demo-repo") {}

  addIssue(i: Partial<SimIssue> & { number: number; title: string }): SimIssue {
    const full: SimIssue = { body: "", state: "open", labels: [], assignees: [], user: "someone", ...i };
    this.issues.set(full.number, full);
    return full;
  }

  addComment(issue: number, body: string, user: string, id?: string): SimComment {
    const c: SimComment = { id: id ?? String(this.nextCommentId++), issue, body, user, created_at: "2026-11-28T09:00:00Z" };
    this.comments.push(c);
    return c;
  }

  writes(): SimCall[] {
    return this.calls.filter((c) => c.method !== "GET");
  }

  /** Every request body as one string: used to look for text that must never be sent. */
  allBodies(): string {
    return this.calls.map((c) => JSON.stringify(c.body ?? "")).join("\n");
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const prefix = `/repos/${this.repo}`;
    const path = decodeURIComponent(url.pathname).startsWith(prefix) ? decodeURIComponent(url.pathname).slice(prefix.length) : url.pathname;
    let body: unknown = undefined;
    if (init?.body) {
      try {
        body = JSON.parse(String(init.body));
      } catch {
        body = String(init.body);
      }
    }
    const rec: SimCall = { method, path: path + (url.search ?? ""), body, status: 0 };
    this.calls.push(rec);
    const injected = this.hook ? await this.hook({ method, path, body }) : null;
    if (injected) {
      rec.status = injected.status;
      return injected;
    }
    // Like GitHub: every commit moves the head of the branch, whatever file it touches. A commit that was started
    // while another one landed on the same branch is refused with 409, even when the two touch different files.
    // Requests that never overlap (one run at a time) are never refused by this.
    if (method === "PUT" && path.startsWith("/contents/")) {
      const branch = (body as { branch?: string } | undefined)?.branch ?? "main";
      const started = this.heads.get(branch) ?? 0;
      await new Promise<void>((r) => setImmediate(r));
      if ((this.heads.get(branch) ?? 0) !== started) {
        rec.status = 409;
        return this.json(409, { message: `${branch} is at a newer commit than the one this request was made against` });
      }
    }
    const res = this.route(method, path, url, body);
    if (method === "PUT" && path.startsWith("/contents/") && res.status < 300) {
      const branch = (body as { branch?: string } | undefined)?.branch ?? "main";
      this.heads.set(branch, (this.heads.get(branch) ?? 0) + 1);
    }
    rec.status = res.status;
    return res;
  };

  private json(status: number, data: unknown): Response {
    return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  }

  private api(i: SimIssue): unknown {
    return {
      number: i.number, title: i.title, body: i.body, state: i.state, locked: !!i.locked,
      labels: i.labels.map((name) => ({ name })), assignees: i.assignees.map((login) => ({ login })), user: { login: i.user },
      ...(i.pull_request ? { pull_request: {} } : {}),
    };
  }

  private route(method: string, path: string, url: URL, body: unknown): Response {
    const b = (body ?? {}) as Record<string, unknown>;
    let m: RegExpMatchArray | null;

    if (method === "GET" && path === "/issues") {
      const open = [...this.issues.values()].filter((i) => i.state === "open");
      return this.json(200, open.map((i) => this.api(i)));
    }
    if ((m = path.match(/^\/issues\/(\d+)$/))) {
      const i = this.issues.get(Number(m[1]));
      if (!i) return this.json(404, { message: "Not Found" });
      if (method === "GET") return this.json(200, this.api(i));
      if (method === "PATCH") {
        if (typeof b.state === "string") i.state = b.state === "closed" ? "closed" : "open";
        if (typeof b.body === "string") i.body = b.body;
        return this.json(200, this.api(i));
      }
    }
    if ((m = path.match(/^\/issues\/(\d+)\/labels$/)) && method === "POST") {
      const i = this.issues.get(Number(m[1]));
      if (!i) return this.json(404, { message: "Not Found" });
      for (const l of (b.labels as string[]) ?? []) if (!i.labels.includes(l)) i.labels.push(l);
      return this.json(200, i.labels.map((name) => ({ name })));
    }
    if ((m = path.match(/^\/issues\/(\d+)\/labels\/(.+)$/)) && method === "DELETE") {
      const i = this.issues.get(Number(m[1]));
      if (!i) return this.json(404, { message: "Not Found" });
      const name = m[2]!;
      if (!i.labels.includes(name)) return this.json(404, { message: "Label does not exist" });
      i.labels = i.labels.filter((l) => l !== name);
      return this.json(200, i.labels.map((n) => ({ name: n })));
    }
    if ((m = path.match(/^\/issues\/(\d+)\/assignees$/))) {
      const i = this.issues.get(Number(m[1]));
      if (!i) return this.json(404, { message: "Not Found" });
      const logins = (b.assignees as string[]) ?? [];
      if (method === "POST") {
        // like GitHub: logins that cannot be assigned are dropped without an error
        for (const l of logins) if (this.assignable.has(l) && !i.assignees.includes(l)) i.assignees.push(l);
        return this.json(201, this.api(i));
      }
      if (method === "DELETE") {
        i.assignees = i.assignees.filter((a) => !logins.includes(a));
        return this.json(200, this.api(i));
      }
    }
    if ((m = path.match(/^\/issues\/(\d+)\/comments(?:\?.*)?$/))) {
      const n = Number(m[1]);
      if (!this.issues.has(n)) return this.json(404, { message: "Not Found" });
      if (method === "GET") return this.json(200, this.comments.filter((c) => c.issue === n).map((c) => ({ id: c.id, body: c.body, user: { login: c.user }, created_at: c.created_at })));
      if (method === "POST") {
        const c = this.addComment(n, String(b.body ?? ""), this.botLogin);
        return this.json(201, { id: c.id, body: c.body });
      }
    }
    if ((m = path.match(/^\/issues\/comments\/(.+)$/)) && method === "PATCH") {
      const c = this.comments.find((x) => x.id === m![1]);
      if (!c) return this.json(404, { message: "Not Found" });
      c.body = String(b.body ?? "");
      return this.json(200, { id: c.id, body: c.body });
    }
    if ((m = path.match(/^\/issues\/(\d+)\/lock$/)) && method === "PUT") {
      const i = this.issues.get(Number(m[1]));
      if (!i) return this.json(404, { message: "Not Found" });
      i.locked = true;
      return this.json(204, null);
    }
    if ((m = path.match(/^\/collaborators\/([^/]+)\/permission$/)) && method === "GET") {
      const p = this.permissions.get(m[1]!);
      return p ? this.json(200, { permission: p }) : this.json(404, { message: "Not a collaborator" });
    }
    // ---- ledger branch: refs and contents
    if (method === "GET" && path === "") return this.json(200, { default_branch: "main" });
    if ((m = path.match(/^\/git\/ref\/heads\/(.+)$/)) && method === "GET") {
      return this.files.has(m[1]!) ? this.json(200, { object: { sha: "sha-" + m[1] } }) : this.json(404, { message: "Not Found" });
    }
    if (method === "POST" && path === "/git/refs") {
      const ref = String(b.ref ?? "").replace("refs/heads/", "");
      if (this.files.has(ref)) return this.json(422, { message: "Reference already exists" });
      this.files.set(ref, new Map());
      return this.json(201, { ref: b.ref });
    }
    if ((m = path.match(/^\/contents\/(.+?)(?:\?.*)?$/))) {
      const file = m[1]!;
      const branch = (method === "GET" ? url.searchParams.get("ref") : (b.branch as string | undefined)) ?? "main";
      const tree = this.files.get(branch);
      if (!tree) return this.json(404, { message: "No commit found for the ref" });
      if (method === "GET") {
        const hit = tree.get(file);
        if (hit) return this.json(200, { content: Buffer.from(hit.text, "utf8").toString("base64"), sha: hit.sha });
        const dir = [...tree.keys()].filter((k) => k.startsWith(file + "/"));
        if (dir.length) return this.json(200, dir.map((k) => ({ name: k.slice(file.length + 1), path: k, type: "file" })));
        return this.json(404, { message: "Not Found" });
      }
      if (method === "PUT") {
        const cur = tree.get(file);
        if (cur && b.sha !== cur.sha) return this.json(409, { message: "sha does not match" });
        if (!cur && b.sha) return this.json(422, { message: "sha was supplied but the file does not exist" });
        tree.set(file, { text: Buffer.from(String(b.content ?? ""), "base64").toString("utf8"), sha: "blob-" + this.shaCounter++ });
        return this.json(cur ? 200 : 201, { content: { sha: tree.get(file)!.sha } });
      }
    }
    return this.json(404, { message: `sim: no route for ${method} ${path}` });
  }
}
