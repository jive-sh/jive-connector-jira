/**
 * Atlassian as this connector sees it, served on this machine: every address it calls, answering in the shapes Jira
 * Cloud's published API description documents (read on 2026-11-30). Every board, task and person here is invented.
 */

export const CODE = "one-time-code";
export const VERIFIER = "v".repeat(43);
export const CLOUD_ID = "11111111-2222-3333-4444-555555555555";
export const SITE = "https://example.atlassian.net";
export const BROUGHT = JSON.stringify({ code: CODE, codeVerifier: VERIFIER });
const CLIENT_ID = "bJChVgBQd0aNUPuFZ8YzYBVZz3X4QTe2";
const REDIRECT = "http://127.0.0.1:31415/jiracloud";
/** In what Jira writes in its errors, which can quote a board's content. */
export const JIRA_WROTE = "words of Jira's own error";

export interface FakeIssue {
  readonly id: string;
  readonly key: string;
  readonly fields: Record<string, unknown>;
}

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly authorization: string | null;
  readonly body: string;
}

export const issue = (key: string, fields: Record<string, unknown> = {}): FakeIssue => ({
  id: `1000${key.replace(/\D/g, "")}`,
  key,
  fields: {
    summary: `Title of ${key}`,
    description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: `Text of ${key}` }] }] },
    status: { name: "In Progress", id: "3" },
    assignee: { accountId: "account-2", displayName: "Invented Person" },
    updated: "2026-11-30T21:15:00.000+0100",
    ...fields,
  },
});

export class FakeJira {
  seen: Array<Seen> = [];
  projects: Array<{ readonly id: string; readonly key: string; readonly name: string }> = [{ id: "501", key: "ABC", name: "Alphabet" }, { id: "502", key: "XYZ", name: "Elsewhere" }];
  /** A project's former key, which Jira still answers with the project. */
  renamedProjects = new Map<string, string>();
  issues: Array<FakeIssue> = [];
  /** A moved issue's former key, which Jira answers with the issue where it is now. */
  moved = new Map<string, string>();
  /** Whether a search answers issues of other projects too, as one read while an issue moves does. */
  searchIgnoresProject = false;
  scope = "read:jira-work offline_access read:jira-user";
  sites: ReadonlyArray<{ readonly id: string; readonly url: string; readonly scopes: ReadonlyArray<string> }> = [{ id: CLOUD_ID, url: SITE, scopes: ["read:jira-work", "read:jira-user"] }];
  noRefreshToken = false;
  mostPerPage = 100;
  warnings: ReadonlyArray<unknown> | null = null;
  pageLoop = false;
  lostPage = false;
  emptyPage = false;
  /** Answers every read of Jira's own API with this status. */
  broken: { readonly status: number; readonly headers?: Readonly<Record<string, string>> } | null = null;
  /** What every call made with the sign-in's token is answered with, however good the token. */
  everyCall: (() => Response) | undefined;
  /** The error Atlassian answers a refresh token it no longer takes with. */
  refreshRefusal: { readonly error: string; readonly error_description: string } = { error: "invalid_grant", error_description: "Unknown or invalid refresh token." };
  sitesBroken = false;
  revokeBroken = false;
  serverOAuth?: { clientId: string; clientSecret: string; redirectUri: string };
  tokenBroken = false;
  ended: Array<string> = [];
  accountId = "account-1";
  private refreshTokens = new Set<string>();
  private accessTokens = new Set<string>();
  private next = 1;
  private readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.answer(request) });

  get address(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  /** Every request that isn't a read, which a read-only connector has only of its own sign-in. */
  get writes(): ReadonlyArray<string> {
    return this.seen.filter(({ method }) => method !== "GET").map(({ path }) => path);
  }

  /** Ends every sign-in, as a person does on Atlassian's own page. */
  endSignIns(): void {
    this.accessTokens.clear();
    this.refreshTokens.clear();
  }

  private issueToken(): Response {
    const access_token = `access-token-${this.next}`;
    const refresh_token = `refresh-token-${this.next}`;
    this.next += 1;
    this.accessTokens.add(access_token);
    this.refreshTokens.add(refresh_token);
    return Response.json({ access_token, token_type: "Bearer", expires_in: 3600, scope: this.scope, ...(this.noRefreshToken ? {} : { refresh_token }) });
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = await request.text();
    const authorization = request.headers.get("authorization");
    this.seen.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), authorization, body });
    if (request.method === "POST" && url.pathname === "/oauth/token") return this.token(JSON.parse(body));
    if (request.method === "POST" && url.pathname === "/oauth/revoke") return this.revoke(JSON.parse(body));
    if (this.everyCall !== undefined) return this.everyCall();
    if (authorization === null || !this.accessTokens.has(authorization.replace(/^Bearer /, ""))) return Response.json({ code: 401, message: JIRA_WROTE }, { status: 401 });
    if (url.pathname === "/oauth/token/accessible-resources") return this.sitesBroken ? new Response(null, { status: 500 }) : Response.json(this.sites);
    const site = `/ex/jira/${CLOUD_ID}/rest/api/3/`;
    if (!url.pathname.startsWith(site)) return Response.json({ code: 404, message: JIRA_WROTE }, { status: 404 });
    if (this.broken !== null) return Response.json({ errorMessages: [JIRA_WROTE] }, this.broken);
    if (request.method !== "GET") return new Response(null, { status: 204 });
    return this.jira(url.pathname.slice(site.length).split("/").map(decodeURIComponent), url.searchParams);
  }

  private token(form: Record<string, string>): Response {
    if (this.tokenBroken) return new Response(null, { status: 503 });
    if (!this.acceptsClient(form)) return Response.json({ error: "invalid_client" }, { status: 401 });
    if (form["grant_type"] === "refresh_token") {
      // Single use, as Atlassian's rotating refresh tokens are.
      return this.refreshTokens.delete(form["refresh_token"] ?? "") ? this.issueToken() : Response.json(this.refreshRefusal, { status: 403 });
    }
    const right = form["grant_type"] === "authorization_code" && form["code"] === CODE && form["code_verifier"] === VERIFIER && form["redirect_uri"] === (form["client_id"] === CLIENT_ID ? REDIRECT : this.serverOAuth?.redirectUri);
    return right ? this.issueToken() : Response.json({ error: "invalid_request", error_description: "authorization_code is invalid" }, { status: 400 });
  }

  private acceptsClient(form: Record<string, string>): boolean {
    if (form["client_id"] === CLIENT_ID) return !("client_secret" in form);
    return this.serverOAuth !== undefined && form["client_id"] === this.serverOAuth.clientId && form["client_secret"] === this.serverOAuth.clientSecret;
  }

  private revoke(form: Record<string, string>): Response {
    if (this.revokeBroken || !this.acceptsClient(form)) return new Response(null, { status: 500 });
    this.refreshTokens.delete(form["token"] ?? "");
    this.ended.push(form["token"] ?? "");
    return new Response(null, { status: 200 });
  }

  private jira(path: ReadonlyArray<string>, query: URLSearchParams): Response {
    const [kind, name] = path;
    if (kind === "myself") return Response.json({ accountId: this.accountId, displayName: "Invented Account", emailAddress: "never@example.com" });
    if (kind === "project" && name === "search") return this.projectPage(query);
    if (kind === "project" && path.length === 2) return this.found(this.projects.find(({ key }) => key === (this.renamedProjects.get(name!) ?? name)));
    if (kind === "issue" && path.length === 2) {
      const key = name!.toUpperCase();
      return this.found(this.issues.find((one) => one.key === (this.moved.get(key) ?? key)));
    }
    if (kind === "search" && name === "jql") return this.issuePage(query);
    return this.found(undefined);
  }

  private found(one: unknown): Response {
    return one === undefined ? Response.json({ errorMessages: [JIRA_WROTE], errors: {} }, { status: 404 }) : Response.json(one);
  }

  private projectPage(query: URLSearchParams): Response {
    const startAt = Number(query.get("startAt"));
    const size = Math.min(Number(query.get("maxResults")), this.mostPerPage);
    const values = this.emptyPage && startAt > 0 ? [] : this.projects.slice(startAt, startAt + size);
    return Response.json({ startAt, maxResults: size, total: this.projects.length, isLast: startAt + size >= this.projects.length, values });
  }

  private issuePage(query: URLSearchParams): Response {
    const project = /^project = "([A-Z0-9_]+)" ORDER BY key ASC$/.exec(query.get("jql") ?? "")?.[1];
    if (project === undefined) return Response.json({ errorMessages: [JIRA_WROTE] }, { status: 400 });
    // A project this account can't see has no issues in a search; Jira doesn't say it is hidden.
    const all = this.issues.filter(({ key }) => this.searchIgnoresProject || key.startsWith(`${project}-`));
    const from = Number(query.get("nextPageToken")?.replace("page-", "") ?? "0");
    const to = from + Math.min(Number(query.get("maxResults")), this.mostPerPage);
    const last = to >= all.length;
    return Response.json({
      issues: all.slice(from, to),
      isLast: last && !this.pageLoop,
      ...(last && !this.pageLoop || this.lostPage ? {} : { nextPageToken: this.pageLoop ? "page-0" : `page-${to}` }),
      ...(this.warnings === null ? {} : { warnings: this.warnings }),
    });
  }
}
