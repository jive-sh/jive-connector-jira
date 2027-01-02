import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { runConnectorConformance } from "jive-abstract-connector";
import { READ_ONLY_RESOURCES } from "../src/component/credential";
import schema from "../src/component/schema";
import { BROUGHT, CLOUD_ID, CODE, FakeJira, JIRA_WROTE, VERIFIER, issue } from "./fake-jira";

/**
 * Real HTTP wire-contract & failure-mode tests for `jive-connector-jira`:
 * - Server OAuth rotating refresh 403/invalid_grant transitions connection to `expired` with zero secret leak
 * - `tasks:list` when project metadata lookup (`GET /project/{key}`) hits 401/403/429/500 (never calls `search/jql`, never leaks `JIRA_WROTE`)
 * - `boards:list` mid-pagination 429/503 refuses instead of returning truncated partial pages and keeps connection live
 */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/boards.ts": () => import("../src/component/boards"),
  "/convex/tasks.ts": () => import("../src/component/tasks"),
};
const ENVIRONMENT = [
  "CONNECTION_KEY",
  "JIRA_API_URL",
  "JIRA_AUTH_URL",
  "JIRA_OAUTH_CLIENT_ID",
  "JIRA_OAUTH_CLIENT_SECRET",
  "JIRA_OAUTH_REDIRECT_URI",
  "REQUIRE_ACCOUNT_ACTIVATION",
] as const;
const before = ENVIRONMENT.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));

type Args = Record<string, unknown>;

const connectedAs = (answer: unknown): string =>
  Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer).connection;

let jira = new FakeJira();
let t: TestConvex<typeof schema>;
let connection: string;

const run = (name: string, args: Args) => t.action(makeFunctionReference<"action", Args, unknown>(name), args);
const query = (name: string, args: Args) => t.query(makeFunctionReference<"query", Args, unknown>(name), args);

beforeEach(async () => {
  await jira.stop();
  jira = new FakeJira();
  for (const name of ENVIRONMENT) delete process.env[name];
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(23)))}`;
  process.env["JIRA_API_URL"] = jira.address;
  process.env["JIRA_AUTH_URL"] = jira.address;
  t = convexTest(schema, modules);
});

const connectForList = async () => {
  connection = connectedAs(
    await run("connection:connect", {
      requested: [...READ_ONLY_RESOURCES],
      organization: "org",
      reach: ["*"],
      blob: BROUGHT,
    }),
  );
  jira.seen = [];
};

afterAll(async () => {
  await jira.stop();
  for (const { name, maybeValue } of before)
    if (Option.isNone(maybeValue)) delete process.env[name];
    else process.env[name] = maybeValue.value;
});

const serverOAuth = {
  clientId: "jira-server-client-id",
  clientSecret: "jira-server-oauth-top-secret",
  redirectUri: "https://server.jive.sh/connectors/oauth/callback",
};

const serverCallback = () => {
  jira.maybeServerOAuth = Option.some(serverOAuth);
  process.env["JIRA_OAUTH_CLIENT_ID"] = serverOAuth.clientId;
  process.env["JIRA_OAUTH_CLIENT_SECRET"] = serverOAuth.clientSecret;
  process.env["JIRA_OAUTH_REDIRECT_URI"] = serverOAuth.redirectUri;
  return JSON.stringify({ code: CODE, verifier: VERIFIER, redirectUri: serverOAuth.redirectUri });
};

const due = (id: string) =>
  t.run(({ db }) => db.patch(Option.getOrThrow(Option.fromNullOr(db.normalizeId("connections", id))), { expiresAt: Date.now() - 1 }));

const secrets = () => [CODE, VERIFIER, serverOAuth.clientSecret, "access-token-", "refresh-token-", JIRA_WROTE];
const oauthForm = Schema.decodeSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));
const stored = () => t.run(({ db }) => db.query("connections").withIndex("by_creation_time").take(2));
type Caller = { readonly connection: string; readonly organization: string };
const task = (input: Caller) => run("tasks:get", { ...input, id: "abc/abc-1" });

describe("Atlassian account conformance", () => {
  test.each(["public", "server"])("checks the %s OAuth client through rotation, expiry, reconnect and revocation", async (client) => {
    const blob = client === "server" ? serverCallback() : BROUGHT;
    const signIn = async () => {
      const answer = await run("connection:connect", { requested: [...READ_ONLY_RESOURCES], organization: "org", reach: ["abc"], blob });
      expect(answer).toMatchObject({ status: "connected", account: { id: `${CLOUD_ID}/${jira.accountId}` } });
      for (const secret of secrets()) expect(JSON.stringify(answer)).not.toContain(secret);
      return connectedAs(answer);
    };
    const ordinaryIssues = [issue("ABC-1"), issue("XYZ-2")];
    jira.issues = ordinaryIssues;

    const report = await Effect.runPromise(
      runConnectorConformance({
        backend: {
          action: t.action.bind(t),
          query: t.query.bind(t),
          mutation: t.mutation.bind(t),
          maybeStoredRows: Option.some(stored),
        },
        httpCallCount: () => jira.seen.length,
        secrets,
        accountKinds: [
          {
            kind: "account",
            organization: "org",
            otherOrganization: "other-org",
            requested: READ_ONLY_RESOURCES,
            connect: async () => {
              connection = await signIn();
              return connection;
            },
            callProtectedResource: async (input) => {
              const before = jira.seen.length;
              const answer = await task(input);
              expect(answer).toMatchObject({ status: "refused" });
              if (input.organization === "org") expect(jira.seen).toHaveLength(before + 1);
              return answer;
            },
            maybeOutOfReachCall: Option.some((input: Caller) => run("tasks:get", { ...input, id: "xyz/xyz-2" })),
            verifyAuthorizedCall: async (input) => {
              await due(input.connection);
              const reply = await task(input);
              expect(reply).toMatchObject({ status: "found", resource: { id: "abc/abc-1", title: "Title of ABC-1" } });
              expect(jira.writes).toEqual(["/oauth/token", "/oauth/token"]);
              expect(Option.getOrThrow(Arr.last(jira.seen))).toMatchObject({
                method: "GET",
                path: `/ex/jira/${CLOUD_ID}/rest/api/3/issue/ABC-1`,
                maybeAuthorization: Option.some("Bearer access-token-2"),
              });
              const rows = await stored();
              expect(rows).toHaveLength(1);
              for (const secret of secrets()) expect(JSON.stringify(rows)).not.toContain(secret);
              return reply;
            },
            maybeSetupStep: Option.none(),
            maybeSecretLeakCheck: Option.some({
              triggerLeak: async () => {
                jira.issues = [issue("ABC-1", { summary: "contains refresh-token-2" })];
              },
              restore: async () => {
                jira.issues = ordinaryIssues;
              },
            }),
            maybeExpiryFlow: Option.some({
              nonExpiryErrors: [403, 429, 503].map((status) => ({
                name: `HTTP ${status}`,
                trigger: async () => {
                  jira.maybeBroken = Option.some({ status, headers: status === 429 ? { "retry-after": "12" } : {} });
                },
                restore: async () => {
                  jira.maybeBroken = Option.none();
                },
              })),
              triggerExpiry: async () => {
                jira.maybeEveryCall = Option.some(() => Response.json({ code: 401, message: JIRA_WROTE }, { status: 401 }));
              },
              restoreAfterExpiry: async () => {
                jira.maybeEveryCall = Option.none();
              },
              reconnect: async () => {
                const reconnected = await signIn();
                expect(reconnected).toBe(connection);
                const input = { connection, organization: "org" };
                expect(await task(input)).toMatchObject({ status: "found", resource: { id: "abc/abc-1" } });
                const before = jira.seen.length;
                expect(await run("tasks:get", { ...input, id: "xyz/xyz-2" })).toMatchObject({ status: "refused" });
                expect(jira.seen).toHaveLength(before);
                return reconnected;
              },
            }),
            maybeVerifyDisconnected: Option.some(async () => {
              expect(jira.ended).toEqual(["refresh-token-2", "refresh-token-3"]);
              expect(await stored()).toEqual([]);
              for (const { body } of jira.seen.filter(({ method }) => method === "POST")) {
                const form = oauthForm(body);
                if (client === "server") expect(form).toMatchObject({ client_id: serverOAuth.clientId, client_secret: serverOAuth.clientSecret });
                else expect(form).not.toHaveProperty("client_secret");
              }
            }),
          },
        ],
      }),
    );
    expect(report).toEqual({ resourceTypesCount: 2, schemaProviders: ["task-board"], verifiedAccountKinds: ["account"] });
  });
});

describe("server OAuth refresh expiry contract", () => {
  test("marks a server OAuth connection expired when rotating refresh is refused, leaking neither client secret nor tokens", async () => {
    const serverConn = connectedAs(
      await run("connection:connect", {
        requested: [...READ_ONLY_RESOURCES],
        organization: "org",
        reach: ["*"],
        blob: serverCallback(),
      }),
    );

    await due(serverConn);
    jira.endSignIns();
    jira.seen = [];
    const answer = await run("boards:list", { connection: serverConn, organization: "org", parent: {} });
    expect(answer).toMatchObject({ status: "refused" });
    expect(jira.seen.map(({ path }) => path)).toEqual(["/oauth/token"]);
    expect(oauthForm(Option.getOrThrow(Arr.head(jira.seen)).body)).toMatchObject({
      client_id: serverOAuth.clientId,
      client_secret: serverOAuth.clientSecret,
      grant_type: "refresh_token",
      refresh_token: "refresh-token-1",
    });
    for (const secret of secrets()) expect(JSON.stringify(answer)).not.toContain(secret);
    expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection: serverConn, status: { _tag: "SignInExpired" } }]);
  });
});

describe("tasks:list project metadata failure contracts", () => {
  beforeEach(connectForList);

  test("fails cleanly on 403/429/500 during project lookup without calling search/jql, and expires sign-in on 401", async () => {
    jira.issues = [issue("ABC-1")];
    for (const status of [403, 429, 500]) {
      jira.seen = [];
      jira.maybeBroken = Option.some({ status, headers: status === 429 ? { "retry-after": "12" } : {} });
      const answer = await run("tasks:list", { connection, organization: "org", parent: { board: "abc" } });
      expect(answer).toMatchObject({ status: "refused" });
      expect(JSON.stringify(answer)).not.toContain(JIRA_WROTE);
      expect(jira.seen.some(({ path }) => path.includes("search/jql"))).toBe(false);
      expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection, status: { _tag: "Connected" } }]);
    }

    // 401 during project lookup (with refresh revoked) expires connection.
    jira.maybeBroken = Option.none();
    jira.endSignIns();
    const expired = await run("tasks:list", { connection, organization: "org", parent: { board: "abc" } });
    expect(expired).toMatchObject({ status: "refused" });
    expect(JSON.stringify(expired)).not.toContain(JIRA_WROTE);
    expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection, status: { _tag: "SignInExpired" } }]);
  });
});

describe("boards:list mid-pagination failure contracts", () => {
  beforeEach(connectForList);

  test("refuses instead of returning truncated partial boards when page 2 returns 429 or 503", async () => {
    jira.projects = [
      { id: "501", key: "AAA", name: "Alpha" },
      { id: "502", key: "BBB", name: "Beta" },
      { id: "503", key: "CCC", name: "Gamma" },
    ];
    jira.mostPerPage = 2;

    for (const failureStatus of [429, 503]) {
      let pageCalls = 0;
      jira.maybeEveryCall = Option.some(() => {
        pageCalls += 1;
        if (pageCalls === 1) {
          return Response.json({
            startAt: 0,
            maxResults: 2,
            total: 3,
            isLast: false,
            values: [
              { id: "501", key: "AAA", name: "Alpha" },
              { id: "502", key: "BBB", name: "Beta" },
            ],
          });
        }
        return Response.json({ errorMessages: [JIRA_WROTE] }, { status: failureStatus, headers: failureStatus === 429 ? { "retry-after": "30" } : {} });
      });

      const answer = await run("boards:list", { connection, organization: "org", parent: {} });
      expect(answer).toMatchObject({ status: "refused" });
      expect(JSON.stringify(answer)).not.toContain(JIRA_WROTE);
      expect(pageCalls).toBe(2);
      expect(jira.seen.some(({ path }) => path.includes(`/ex/jira/${CLOUD_ID}/rest/api/3/project/search`))).toBe(true);
      expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection, status: { _tag: "Connected" } }]);
    }
  });
});
