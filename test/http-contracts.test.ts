import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Option, Schema } from "effect";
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

const CALLER = { holder: "workflow:org/contracts", organization: "org" };
type Args = Record<string, unknown>;

const connectedAs = (answer: unknown): string =>
  Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer).connection;

let jira = new FakeJira();
let t: TestConvex<typeof schema>;
let connection: string;

const run = (name: string, args: Args) => t.action(makeFunctionReference<"action", Args, unknown>(name), args);
const query = (name: string, args: Args) => t.query(makeFunctionReference<"query", Args, unknown>(name), args);
const mutation = (name: string, args: Args) => t.mutation(makeFunctionReference<"mutation", Args, unknown>(name), args);
const allow = (conn: string, grants: ReadonlyArray<Args>) =>
  mutation("connection:allow", { connection: conn, organization: "org", holder: CALLER.holder, grants: [...grants] });

beforeEach(async () => {
  await jira.stop();
  jira = new FakeJira();
  for (const name of ENVIRONMENT) delete process.env[name];
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(23)))}`;
  process.env["JIRA_API_URL"] = jira.address;
  process.env["JIRA_AUTH_URL"] = jira.address;
  t = convexTest(schema, modules);
  connection = connectedAs(
    await run("connection:connect", {
      requested: [...READ_ONLY_RESOURCES],
      organization: "org",
      reach: ["*"],
      blob: BROUGHT,
    }),
  );
  await allow(connection, [
    { resourceType: "board", instance: "*", permission: "read" },
    { resourceType: "task", instance: "*", permission: "read" },
  ]);
  jira.seen = [];
});

afterAll(async () => {
  await jira.stop();
  for (const { name, maybeValue } of before)
    if (Option.isNone(maybeValue)) delete process.env[name];
    else process.env[name] = maybeValue.value;
});

describe("server OAuth refresh expiry contract", () => {
  test("marks a server OAuth connection expired when rotating refresh is refused, leaking neither client secret nor tokens", async () => {
    const clientSecret = "jira-server-oauth-top-secret";
    const serverOAuth = {
      clientId: "jira-server-client-id",
      clientSecret,
      redirectUri: "https://server.jive.sh/connectors/oauth/callback",
    };
    jira.maybeServerOAuth = Option.some(serverOAuth);
    process.env["JIRA_OAUTH_CLIENT_ID"] = serverOAuth.clientId;
    process.env["JIRA_OAUTH_CLIENT_SECRET"] = serverOAuth.clientSecret;
    process.env["JIRA_OAUTH_REDIRECT_URI"] = serverOAuth.redirectUri;

    const serverConn = connectedAs(
      await run("connection:connect", {
        requested: [...READ_ONLY_RESOURCES],
        organization: "org",
        reach: ["*"],
        blob: JSON.stringify({ code: CODE, codeVerifier: VERIFIER }),
      }),
    );
    await allow(serverConn, [{ resourceType: "board", instance: "*", permission: "read" }]);

    // Revoke both access and refresh tokens on Atlassian's side.
    jira.endSignIns();
    const answer = await run("boards:list", { connection: serverConn, caller: CALLER, parent: {} });
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain(clientSecret);
    expect(JSON.stringify(answer)).not.toContain(JIRA_WROTE);
    expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection: serverConn, status: { _tag: "SignInExpired" } }]);
  });
});

describe("tasks:list project metadata failure contracts", () => {
  test("fails cleanly on 403/429/500 during project lookup without calling search/jql, and expires sign-in on 401", async () => {
    jira.issues = [issue("ABC-1")];
    for (const status of [403, 429, 500]) {
      jira.seen = [];
      jira.maybeBroken = Option.some({ status, headers: status === 429 ? { "retry-after": "12" } : {} });
      const answer = await run("tasks:list", { connection, caller: CALLER, parent: { board: "abc" } });
      expect(answer).toMatchObject({ status: "refused" });
      expect(JSON.stringify(answer)).not.toContain(JIRA_WROTE);
      expect(jira.seen.some(({ path }) => path.includes("search/jql"))).toBe(false);
      expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection, status: { _tag: "Connected" } }]);
    }

    // 401 during project lookup (with refresh revoked) expires connection.
    jira.maybeBroken = Option.none();
    jira.endSignIns();
    const expired = await run("tasks:list", { connection, caller: CALLER, parent: { board: "abc" } });
    expect(expired).toMatchObject({ status: "refused" });
    expect(JSON.stringify(expired)).not.toContain(JIRA_WROTE);
    expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection, status: { _tag: "SignInExpired" } }]);
  });
});

describe("boards:list mid-pagination failure contracts", () => {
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

      const answer = await run("boards:list", { connection, caller: CALLER, parent: {} });
      expect(answer).toMatchObject({ status: "refused" });
      expect(JSON.stringify(answer)).not.toContain(JIRA_WROTE);
      expect(pageCalls).toBe(2);
      expect(jira.seen.some(({ path }) => path.includes(`/ex/jira/${CLOUD_ID}/rest/api/3/project/search`))).toBe(true);
      expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection, status: { _tag: "Connected" } }]);
    }
  });
});
