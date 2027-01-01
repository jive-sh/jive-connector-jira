/**
 * Atlassian as this connector sees it, served on this machine: every address it calls, answering in the shapes Jira
 * Cloud's published API description documents (read on 2026-11-30). Every board, task and person here is invented.
 */
import { Array as Arr, Option, Record as Rec, Schema, pipe } from "effect";
import { HttpServerResponse } from "effect/http";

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
  readonly maybeAuthorization: Option.Option<string>;
  readonly body: string;
}

const FormBody = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
type Form = typeof FormBody.Type;
const empty = (status: number): Response => HttpServerResponse.toWeb(HttpServerResponse.empty({ status }));
/** What Jira answers for what it hasn't. */
const notFound = (): Response => Response.json({ errorMessages: [JIRA_WROTE], errors: {} }, { status: 404 });
const has = (form: Form, name: string, value: string): boolean => Option.contains(Rec.get(form, name), value);
const queried = (query: URLSearchParams, name: string): Option.Option<string> => Option.fromNullOr(query.get(name));
const numberIn = (query: URLSearchParams, name: string): number => Number(Option.getOrThrow(queried(query, name)));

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
  projects: Array<{ readonly id: string; readonly key: string; readonly name: string }> = [
    { id: "501", key: "ABC", name: "Alphabet" },
    { id: "502", key: "XYZ", name: "Elsewhere" },
  ];
  /** A project's former key, which Jira still answers with the project. */
  renamedProjects = new Map<string, string>();
  issues: Array<FakeIssue> = [];
  /** A moved issue's former key, which Jira answers with the issue where it is now. */
  moved = new Map<string, string>();
  /** Whether a search answers issues of other projects too, as one read while an issue moves does. */
  searchIgnoresProject = false;
  scope = "read:jira-work offline_access read:jira-user";
  sites: ReadonlyArray<{ readonly id: string; readonly url: string; readonly scopes: ReadonlyArray<string> }> = [
    { id: CLOUD_ID, url: SITE, scopes: ["read:jira-work", "read:jira-user"] },
  ];
  noRefreshToken = false;
  mostPerPage = 100;
  maybeWarnings: Option.Option<ReadonlyArray<unknown>> = Option.none();
  pageLoop = false;
  lostPage = false;
  emptyPage = false;
  /** Answers every read of Jira's own API with this status. */
  maybeBroken: Option.Option<{ readonly status: number; readonly headers: Readonly<Record<string, string>> }> = Option.none();
  /** What every call made with the sign-in's token is answered with, however good the token. */
  maybeEveryCall: Option.Option<() => Response> = Option.none();
  /** The error Atlassian answers a refresh token it no longer takes with. */
  refreshRefusal: { readonly error: string; readonly error_description: string } = {
    error: "invalid_grant",
    error_description: "Unknown or invalid refresh token.",
  };
  sitesBroken = false;
  revokeBroken = false;
  /** The server's own OAuth client, once Atlassian knows one. */
  maybeServerOAuth: Option.Option<{ readonly clientId: string; readonly clientSecret: string; readonly redirectUri: string }> = Option.none();
  tokenBroken = false;
  ended: Array<string> = [];
  accountId = "account-1";
  private refreshTokens = new Set<string>();
  private accessTokens = new Set<string>();
  private next = 1;
  private readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.answer(request) });

  get address(): string {
    return this.server.url.origin;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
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
    const maybeAuthorization = Option.fromNullOr(request.headers.get("authorization"));
    this.seen.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), maybeAuthorization, body });
    if (request.method === "POST" && url.pathname === "/oauth/token") return this.token(Schema.decodeSync(FormBody)(body));
    if (request.method === "POST" && url.pathname === "/oauth/revoke") return this.revoke(Schema.decodeSync(FormBody)(body));
    if (Option.isSome(this.maybeEveryCall)) return this.maybeEveryCall.value();
    if (!Option.exists(maybeAuthorization, (authorization) => this.accessTokens.has(authorization.replace(/^Bearer /, ""))))
      return Response.json({ code: 401, message: JIRA_WROTE }, { status: 401 });
    if (url.pathname === "/oauth/token/accessible-resources") return this.sitesBroken ? empty(500) : Response.json(this.sites);
    const site = `/ex/jira/${CLOUD_ID}/rest/api/3/`;
    if (!url.pathname.startsWith(site)) return Response.json({ code: 404, message: JIRA_WROTE }, { status: 404 });
    if (Option.isSome(this.maybeBroken)) return Response.json({ errorMessages: [JIRA_WROTE] }, this.maybeBroken.value);
    if (request.method !== "GET") return empty(204);
    return this.jira(url.pathname.slice(site.length).split("/").map(decodeURIComponent), url.searchParams);
  }

  private token(form: Form): Response {
    if (this.tokenBroken) return empty(503);
    if (!this.acceptsClient(form)) return Response.json({ error: "invalid_client" }, { status: 401 });
    if (has(form, "grant_type", "refresh_token")) {
      // Single use, as Atlassian's rotating refresh tokens are.
      return Option.exists(Rec.get(form, "refresh_token"), (token) => this.refreshTokens.delete(token))
        ? this.issueToken()
        : Response.json(this.refreshRefusal, { status: 403 });
    }
    const maybeRedirect = has(form, "client_id", CLIENT_ID) ? Option.some(REDIRECT) : Option.map(this.maybeServerOAuth, ({ redirectUri }) => redirectUri);
    const right =
      has(form, "grant_type", "authorization_code") &&
      has(form, "code", CODE) &&
      has(form, "code_verifier", VERIFIER) &&
      Option.exists(maybeRedirect, (redirect) => has(form, "redirect_uri", redirect));
    return right ? this.issueToken() : Response.json({ error: "invalid_request", error_description: "authorization_code is invalid" }, { status: 400 });
  }

  private acceptsClient(form: Form): boolean {
    if (has(form, "client_id", CLIENT_ID)) return !("client_secret" in form);
    return Option.exists(this.maybeServerOAuth, ({ clientId, clientSecret }) => has(form, "client_id", clientId) && has(form, "client_secret", clientSecret));
  }

  private revoke(form: Form): Response {
    if (this.revokeBroken || !this.acceptsClient(form)) return empty(500);
    const token = Option.getOrThrow(Rec.get(form, "token"));
    this.refreshTokens.delete(token);
    this.ended.push(token);
    return empty(200);
  }

  private jira(path: ReadonlyArray<string>, query: URLSearchParams): Response {
    const asked = path.join("/");
    if (asked === "myself") return Response.json({ accountId: this.accountId, displayName: "Invented Account", emailAddress: "never@example.com" });
    if (asked === "project/search") return this.projectPage(query);
    if (asked === "search/jql") return this.issuePage(query);
    const named = (kind: string): Option.Option<string> => (path.length === 2 && Option.contains(Arr.head(path), kind) ? Arr.last(path) : Option.none());
    const now = (former: ReadonlyMap<string, string>, key: string): string => Option.getOrElse(Option.fromUndefinedOr(former.get(key)), () => key);
    const findProject = (idOrKey: string) => Arr.findFirst(this.projects, (one) => one.id === idOrKey || one.key === now(this.renamedProjects, idOrKey));
    const findIssue = (idOrKey: string) => Arr.findFirst(this.issues, (one) => one.id === idOrKey || one.key === now(this.moved, idOrKey.toUpperCase()));
    const maybeFound = Option.orElse(Option.flatMap(named("project"), findProject), () => Option.flatMap(named("issue"), findIssue));
    return Option.match(maybeFound, { onNone: notFound, onSome: (one) => Response.json(one) });
  }

  private projectPage(query: URLSearchParams): Response {
    const startAt = numberIn(query, "startAt");
    const size = Math.min(numberIn(query, "maxResults"), this.mostPerPage);
    const values = this.emptyPage && startAt > 0 ? [] : this.projects.slice(startAt, startAt + size);
    return Response.json({ startAt, maxResults: size, total: this.projects.length, isLast: startAt + size >= this.projects.length, values });
  }

  private issuePage(query: URLSearchParams): Response {
    const maybeProject = pipe(
      queried(query, "jql"),
      Option.flatMap((jql) => Option.fromNullOr(/^project = "([A-Z0-9_]+)" ORDER BY key ASC$/.exec(jql))),
      Option.flatMap(Arr.get(1)),
    );
    if (Option.isNone(maybeProject)) return Response.json({ errorMessages: [JIRA_WROTE] }, { status: 400 });
    // A project this account can't see has no issues in a search; Jira doesn't say it is hidden.
    const all = this.issues.filter(({ key }) => this.searchIgnoresProject || key.startsWith(`${maybeProject.value}-`));
    const from = Option.match(queried(query, "nextPageToken"), { onNone: () => 0, onSome: (token) => Number(token.replace("page-", "")) });
    const to = from + Math.min(numberIn(query, "maxResults"), this.mostPerPage);
    const last = to >= all.length;
    return Response.json({
      issues: all.slice(from, to),
      isLast: last && !this.pageLoop,
      ...((last && !this.pageLoop) || this.lostPage ? {} : { nextPageToken: this.pageLoop ? "page-0" : `page-${to}` }),
      ...Option.match(this.maybeWarnings, { onNone: () => ({}), onSome: (warnings) => ({ warnings }) }),
    });
  }
}
