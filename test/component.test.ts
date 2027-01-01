import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Effect, Option, Record as Rec, Schema, Struct, pipe } from "effect";
import { taskBoard } from "jive-resource-provider-task-board";
import { READ_ONLY_RESOURCES } from "../src/component/credential";
import schema from "../src/component/schema";
import { jiraSystem } from "../src/component/jira/system";
import { jiraHttpLayer } from "../src/component/jira/http/impl";
import { JiraHttp } from "../src/component/jira/http/interface";
import { BROUGHT, CLOUD_ID, CODE, FakeJira, JIRA_WROTE, SITE, VERIFIER, issue, type FakeIssue } from "./fake-jira";

/** The component's own functions on an in-memory Convex: the check in front of Jira, and Jira behind it. */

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

/** An object as it crosses to the component or back, where a field can be null, from its JSON. */
const wire = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
/** The first item, or a failure that says there is none. */
const first = <A>(list: ReadonlyArray<A>): A => Option.getOrThrow(Arr.head(list));
const reader =
  <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  (answer: unknown): S["Type"] =>
    Schema.decodeUnknownSync(schema)(answer);
/** The id of the connection a sign-in answered with; throws for a refusal, naming it. */
const connectedAs = (answer: unknown): string => reader(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer).connection;
const statusOf = (answer: unknown) => reader(Schema.Struct({ status: Schema.String }))(answer).status;
const accountsIn = reader(Schema.Array(Schema.Struct({ connection: Schema.String, status: Schema.Unknown })));
const keysIn = (answer: unknown) =>
  reader(Schema.Struct({ resources: Schema.Array(Schema.Struct({ key: Schema.String })) }))(answer).resources.map(({ key }) => key);

let jira = new FakeJira();
let t: TestConvex<typeof schema>;
let connection: string;

const run = (name: string, args: Args) => t.action(makeFunctionReference<"action", Args, unknown>(name), args);
const query = (name: string, args: Args) => t.query(makeFunctionReference<"query", Args, unknown>(name), args);
const mutation = (name: string, args: Args) => t.mutation(makeFunctionReference<"mutation", Args, unknown>(name), args);
const connectTo = (reach: ReadonlyArray<string>, organization = "org", blob = BROUGHT) =>
  run("connection:connect", { requested: [...READ_ONLY_RESOURCES], organization, reach: [...reach], blob });
const readTasks = (instance = "*") => ({ resourceType: "task", instance, permission: "read" });
const getTask = (id: string, organization = "org") => run("tasks:get", { connection, organization, id });
const listTasks = (board = "abc", organization = "org") => run("tasks:list", { connection, organization, parent: { board } });
const resolveTask = (name: string, organization = "org") => run("tasks:resolve", { connection, organization, name });
const getBoard = (id: string, organization = "org") => run("boards:get", { connection, organization, id });
const listBoards = (organization = "org") => run("boards:list", { connection, organization, parent: {} });
const resolveBoard = (name: string, organization = "org") => run("boards:resolve", { connection, organization, name });
/** Requests to Jira's own API, not those of the sign-in. */
const reads = () => jira.seen.filter(({ path }) => path.startsWith("/ex/"));

const useConnection = async (reach: ReadonlyArray<string>) => {
  connection = connectedAs(await connectTo(reach));
  jira.seen = [];
  jira.ended = [];
};

beforeEach(async () => {
  await jira.stop();
  jira = new FakeJira();
  for (const name of ENVIRONMENT) delete process.env[name];
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  process.env["JIRA_API_URL"] = jira.address;
  process.env["JIRA_AUTH_URL"] = jira.address;
  t = convexTest(schema, modules);
  await useConnection(["*"]);
});
afterAll(async () => {
  await jira.stop();
  for (const { name, maybeValue } of before)
    if (Option.isNone(maybeValue)) delete process.env[name];
    else process.env[name] = maybeValue.value;
});

const WRITES = [
  { label: "boards:update by key", name: "boards:update", args: { id: "abc", changes: { name: "Other" } } },
  { label: "boards:update by numeric id", name: "boards:update", args: { id: "501", changes: { name: "Other" } } },
  { label: "boards:remove by key", name: "boards:remove", args: { id: "abc" } },
  { label: "boards:remove by numeric id", name: "boards:remove", args: { id: "501" } },
  { label: "tasks:create", name: "tasks:create", args: { spec: { board: "ABC", title: "New" } } },
  { label: "tasks:update title by key", name: "tasks:update", args: { id: "abc/abc-1", changes: { title: "Other" } } },
  { label: "tasks:update title by numeric id", name: "tasks:update", args: { id: "10001", changes: { title: "Other" } } },
  { label: "tasks:update status by key", name: "tasks:update", args: { id: "abc/abc-1", changes: { status: "Done" } } },
  { label: "tasks:remove by key", name: "tasks:remove", args: { id: "abc/abc-1" } },
  { label: "tasks:remove by numeric id", name: "tasks:remove", args: { id: "10001" } },
];

describe("requested resources", () => {
  test("warns about the dropped board on replacement and keeps only the checked task", async () => {
    const requested = READ_ONLY_RESOURCES.filter(({ resourceType }) => resourceType === "task");
    const replacing = { connection, organization: "org" };
    const Providers = Schema.Array(
      Schema.Struct({ resourceTypes: Schema.Array(Schema.Struct({ name: Schema.String, label: Schema.String, permissions: Schema.Array(Schema.String) })) }),
    );
    const board = first(
      reader(Providers)(await query("connection:schema", {}))
        .flatMap(({ resourceTypes }) => resourceTypes)
        .filter(({ name }) => name === "board"),
    );
    expect(board).toMatchObject({ permissions: ["read"] });
    const base = reader(Schema.StructWithRest(Schema.Struct({ warning: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)]))(
      await query("connection:request", { requested }),
    );
    expect(base).toMatchObject({ status: "ready", request: { scopes: ["read:jira-work", "read:jira-user"], parameters: {} } });
    expect(await query("connection:request", { requested, replacing })).toEqual({
      ...base,
      warning: `${base.warning} If you replace this sign-in, you’ll lose access to ${board.label}.`,
    });

    expect(await run("connection:connect", { requested, organization: "org", reach: ["*"], blob: BROUGHT })).toMatchObject({ status: "connected", connection });
    expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection, resources: requested }]);
    jira.issues = [issue("ABC-1")];
    expect(await getBoard("abc")).toEqual({ status: "refused", reason: `${board.label} isn't enabled on this connection` });
    expect(await getBoard("501")).toEqual({ status: "refused", reason: `${board.label} isn't enabled on this connection` });
    expect(await resolveBoard("abc")).toEqual({ status: "refused", reason: `${board.label} isn't enabled on this connection` });
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    expect(await getTask("10001")).toMatchObject({ status: "found" });
    expect(await resolveTask("abc/abc-1")).toEqual({ status: "resolved", immutableId: "10001" });
  });

  test("keeps both read types available on a pre-redesign connection", async () => {
    await t.run(async (ctx) => {
      const row = first(await ctx.db.query("connections").withIndex("by_creation_time").take(256));
      await ctx.db.replace(row._id, Struct.omit(row, ["resources"]));
    });
    expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection, resources: READ_ONLY_RESOURCES }]);
  });

  test("connection.schema describes the read-only task-board provider with permissionCapabilities", async () => {
    const Providers = Schema.Array(
      Schema.Struct({
        provider: Schema.String,
        resourceTypes: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            module: Schema.String,
            permissions: Schema.Array(Schema.String),
            permissionCapabilities: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
          }),
        ),
      }),
    );
    const decoded = Schema.decodeUnknownSync(Providers)(await query("connection:schema", {}));
    const readOnly = (capabilities: Readonly<Record<string, ReadonlyArray<string>>>) => Rec.filter(capabilities, (_, permission) => permission === "read");
    expect(decoded).toEqual([
      {
        provider: "task-board",
        resourceTypes: [
          {
            name: "board",
            module: "boards",
            permissions: ["read"],
            permissionCapabilities: Option.some(readOnly(taskBoard.resourceTypes.board.permissionCapabilities)),
          },
          {
            name: "task",
            module: "tasks",
            permissions: ["read"],
            permissionCapabilities: Option.some(readOnly(taskBoard.resourceTypes.task.permissionCapabilities)),
          },
        ],
      },
    ]);
    for (const resourceType of decoded.flatMap((provider) => provider.resourceTypes)) {
      const maybeCapabilities = resourceType.permissionCapabilities;
      expect(Option.isSome(maybeCapabilities)).toBe(true);
      if (Option.isSome(maybeCapabilities)) {
        const capabilities = maybeCapabilities.value;
        expect(Object.keys(capabilities)).toEqual(["read"]);
        for (const entries of Object.values(capabilities)) {
          expect(entries.length).toBeGreaterThan(0);
          expect(entries.every((entry) => entry.trim().length > 0)).toBe(true);
        }
      }
    }
  });

  test("connection.options exposes the declared Atlassian account option and connection.setupSteps is empty", async () => {
    expect(await query("connection:options", {})).toEqual([
      {
        id: "default",
        label: "Atlassian account",
        description: "Sign in with your Atlassian account via OAuth.",
        canonicalType: "account",
        signInHost: "auth.atlassian.com",
        inputs: [],
        steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
      },
    ]);
    expect(await query("connection:setupSteps", {})).toEqual([]);
  });
});

describe("read only", () => {
  test("declares only read permissions and refuses write on issue", async () => {
    expect(await query("connection:types", {})).toEqual([
      { provider: "task-board", type: "board", permissions: ["read"] },
      { provider: "task-board", type: "task", permissions: ["read"] },
    ]);
    for (const [resourceType, instance] of [
      ["board", "abc"],
      ["task", "abc/abc-1"],
    ] as const) {
      expect(
        await run("connection:issue", {
          connection,
          organization: "org",
          grant: { resourceType, instance, permission: "write" },
          job: { repository: { id: "1", owner: "org", name: "site" }, environment: "latest", step: "deploy", idToken: "some-token" },
        }),
      ).toMatchObject({ status: "refused", reason: expect.stringContaining('no permission "write"') });
    }
    expect(jira.seen).toEqual([]);
  });

  test.each(WRITES)("$label is refused as read only, and Jira isn't asked", async ({ name, args }) => {
    jira.issues = [issue("ABC-1")];
    expect(await run(name, { connection, organization: "org", ...args })).toEqual({ status: "refused", reason: "the Jira connector is read only" });
    expect(jira.seen).toEqual([]);
  });

  test("writes with numeric IDs under narrow reach are refused as read only without calling Jira", async () => {
    await useConnection(["abc"]);
    jira.issues = [issue("ABC-1")];
    for (const { name, args } of WRITES.filter(({ label }) => label.includes("numeric id"))) {
      expect(await run(name, { connection, organization: "org", ...args })).toEqual({ status: "refused", reason: "the Jira connector is read only" });
    }
    expect(jira.seen).toEqual([]);
  });

  test("a status transition is refused by the Jira code itself, and Jira isn't asked", async () => {
    const system = jiraSystem(() => ({ api: jira.address, auth: jira.address }));
    expect(await Effect.runPromise(system.resources.task.update())).toEqual({ status: "refused", reason: "the Jira connector is read only" });
    expect(jira.seen).toEqual([]);
  });

  test("every request a read makes of Jira is a GET", async () => {
    jira.issues = [issue("ABC-1")];
    await getTask("abc/abc-1");
    await getTask("10001");
    await resolveTask("abc/abc-1");
    await listTasks();
    await getBoard("abc");
    await getBoard("501");
    await resolveBoard("abc");
    await listBoards();
    expect(reads().length).toBeGreaterThanOrEqual(9);
    expect(jira.writes).toEqual([]);
  });

  test("no job gets a credential", async () => {
    expect(
      await run("connection:issue", {
        connection,
        organization: "org",
        grant: readTasks("abc/abc-1"),
        job: { repository: { id: "1", owner: "org", name: "site" }, environment: "latest", step: "deploy", idToken: "some-token" },
      }),
    ).toMatchObject({ status: "refused" });
    expect(jira.seen).toEqual([]);
  });

  test("the Jira system itself refuses to issue a credential", async () => {
    const system = jiraSystem(() => ({ api: jira.address, auth: jira.address }));
    expect(await Effect.runPromise(system.issue())).toEqual({
      status: "refused",
      reason: "the Jira connector gives no job a credential; a job reads boards and tasks through it",
    });
    expect(jira.seen).toEqual([]);
  });

  test("a path segment cannot add a query or another path segment to a read", async () => {
    await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const http = yield* JiraHttp;
          yield* http.read({
            accessToken: "fake-access-token",
            path: ["ex", "jira", CLOUD_ID, "rest", "api", "3", "issue", "ABC-1/other?fields=*#fragment"],
            query: {},
          });
        }),
        Effect.provide(jiraHttpLayer({ api: jira.address, auth: jira.address })),
      ),
    );
    expect(jira.seen).toHaveLength(1);
    expect(first(jira.seen)).toMatchObject({
      path: `/ex/jira/${CLOUD_ID}/rest/api/3/issue/ABC-1%2Fother%3Ffields%3D*%23fragment`,
      query: {},
    });
  });
});

describe("a permission missing", () => {
  test("another organization is refused across every read, resolve, and issue call, and Jira isn't asked", async () => {
    jira.issues = [issue("ABC-1")];
    const missing = { status: "refused", reason: "the connection doesn't exist" };
    for (const call of [
      () => getTask("abc/abc-1", "other-org"),
      () => getTask("10001", "other-org"),
      () => resolveTask("abc/abc-1", "other-org"),
      () => listTasks("abc", "other-org"),
      () => getBoard("abc", "other-org"),
      () => getBoard("501", "other-org"),
      () => resolveBoard("abc", "other-org"),
      () => listBoards("other-org"),
      () =>
        run("connection:issue", {
          connection,
          organization: "other-org",
          grant: readTasks("abc/abc-1"),
          job: { repository: { id: "1", owner: "org", name: "site" }, environment: "latest", step: "deploy", idToken: "some-token" },
        }),
    ]) {
      expect(await call()).toEqual(missing);
    }
    expect(jira.seen).toEqual([]);
  });

  test("in Jira, on one task: the task is missing, as Jira says", async () => {
    expect(await getTask("abc/abc-1")).toEqual({ status: "missing" });
  });

  test("in Jira, on a board: listing it is refused, not answered as empty", async () => {
    jira.projects = [];
    expect(await listTasks()).toMatchObject({ status: "refused", reason: expect.stringContaining("can't see it") });
  });

  test.each([
    { status: 401, reason: "sign in again", headers: {} },
    { status: 403, reason: "has no permission", headers: {} },
    { status: 500, reason: "Jira refused (HTTP 500)", headers: {} },
    { status: 302, reason: "Jira refused (HTTP 302)", headers: { location: "https://example.com/" } },
    { status: 429, reason: "it is asked; it asks to wait 30 seconds (HTTP 429)", headers: { "retry-after": "30" } },
    { status: 429, reason: "it is asked; it asks to wait some seconds (HTTP 429)", headers: { "retry-after": "Mon, 30 Nov 2026 20:15:00 GMT" } },
    { status: 429, reason: "it is asked (HTTP 429)", headers: {} },
  ] satisfies ReadonlyArray<{ status: number; reason: string; headers: Record<string, string> }>)(
    "in Jira, as HTTP $status, says so without Jira's own words",
    async ({ status, reason, headers }) => {
      jira.maybeBroken = Option.some({ status, headers });
      for (const read of [() => getTask("abc/abc-1"), () => listTasks(), () => getBoard("abc"), () => listBoards()]) {
        const answer = await read();
        // Read first: Bun's toMatchObject puts the matcher in place of the reason it matched.
        expect(JSON.stringify(answer)).not.toContain(JIRA_WROTE);
        expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining(reason) });
      }
    },
  );
});

describe("the connection's reach", () => {
  test("refuses a board outside it across reads and resolve", async () => {
    await useConnection(["abc"]);
    jira.issues = [issue("ABC-1"), issue("XYZ-2")];
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    expect(await resolveTask("abc/abc-1")).toEqual({ status: "resolved", immutableId: "10001" });
    expect(await resolveBoard("abc")).toEqual({ status: "resolved", immutableId: "501" });
    jira.seen = [];
    expect(await getTask("xyz/xyz-2")).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
    expect(await resolveTask("xyz/xyz-2")).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
    expect(await listTasks("xyz")).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
    expect(await getBoard("xyz")).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
    expect(await resolveBoard("xyz")).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
    expect(jira.seen).toEqual([]);
  });

  test("enforces reach on numeric board and task IDs", async () => {
    await useConnection(["abc"]);
    jira.issues = [issue("ABC-1"), issue("XYZ-2")];
    expect(await getBoard("501")).toEqual({ status: "found", resource: { id: "abc", name: "Alphabet", url: `${SITE}/browse/ABC` } });
    expect(await getBoard("502")).toEqual({ status: "refused", reason: 'the connection doesn\'t reach "xyz"' });
    expect(await getTask("10001")).toMatchObject({ status: "found", resource: { id: "abc/abc-1", key: "ABC-1", board: "abc" } });
    expect(await getTask("10002")).toEqual({ status: "refused", reason: 'the connection doesn\'t reach "xyz"' });
  });

  test("isn't passed by another board's task under an allowed board's name", async () => {
    await useConnection(["abc"]);
    jira.issues = [issue("XYZ-1")];
    expect(await getTask("abc/xyz-1")).toEqual({ status: "missing" });
    expect(await resolveTask("abc/xyz-1")).toEqual({ status: "not_found" });
    expect(jira.seen).toEqual([]);
  });

  test("isn't passed by a task moved to another board", async () => {
    await useConnection(["abc"]);
    jira.issues = [issue("XYZ-1")];
    jira.moved.set("ABC-1", "XYZ-1");
    expect(await getTask("abc/abc-1")).toEqual({ status: "missing" });
    expect(await resolveTask("abc/abc-1")).toEqual({ status: "not_found" });
    expect(await getTask("10001")).toEqual({ status: "refused", reason: 'the connection doesn\'t reach "xyz"' });
  });

  test("isn't passed by a board's former key", async () => {
    await useConnection(["old"]);
    jira.renamedProjects.set("OLD", "ABC");
    jira.issues = [issue("ABC-1")];
    expect(await getBoard("old")).toEqual({ status: "missing" });
    expect(await resolveBoard("old")).toEqual({ status: "not_found" });
    expect(await getBoard("501")).toEqual({ status: "refused", reason: 'the connection doesn\'t reach "abc"' });
    expect(await listTasks("old")).toMatchObject({ status: "refused" });
  });

  test("isn't passed by a task of another board in a search's answer", async () => {
    await useConnection(["abc"]);
    jira.issues = [issue("ABC-1"), issue("XYZ-1")];
    jira.searchIgnoresProject = true;
    expect(keysIn(await listTasks())).toEqual(["ABC-1"]);
  });
});

describe("resolve and numeric IDs", () => {
  test("boards:resolve maps a project key to its numeric Jira project ID", async () => {
    expect(await resolveBoard("ABC")).toEqual({ status: "resolved", immutableId: "501" });
    expect(await resolveBoard("abc")).toEqual({ status: "resolved", immutableId: "501" });
    expect(await resolveBoard("none")).toEqual({ status: "not_found" });
    jira.renamedProjects.set("OLD", "ABC");
    expect(await resolveBoard("old")).toEqual({ status: "not_found" });
    jira.seen = [];
    expect(await resolveBoard("501")).toEqual({ status: "refused", reason: "that is no board id" });
    expect(jira.seen).toEqual([]);
  });

  test("boards:get accepts a numeric Jira project ID", async () => {
    expect(await getBoard("501")).toEqual({ status: "found", resource: { id: "abc", name: "Alphabet", url: `${SITE}/browse/ABC` } });
    expect(await getBoard("99999")).toEqual({ status: "missing" });
  });

  test("tasks:resolve maps a task key to its numeric Jira issue ID", async () => {
    jira.issues = [issue("ABC-1")];
    expect(await resolveTask("ABC/abc-1")).toEqual({ status: "resolved", immutableId: "10001" });
    expect(await resolveTask("abc/abc-1")).toEqual({ status: "resolved", immutableId: "10001" });
    expect(await resolveTask("abc/abc-9")).toEqual({ status: "not_found" });
    jira.seen = [];
    expect(await resolveTask("10001")).toEqual({ status: "refused", reason: "that is no task id" });
    expect(await resolveTask("abc/xyz-1")).toEqual({ status: "not_found" });
    expect(jira.seen).toEqual([]);
  });

  test("tasks:get accepts a numeric Jira issue ID and follows moves within reach", async () => {
    jira.issues = [issue("ABC-12")];
    expect(await getTask("100012")).toEqual({
      status: "found",
      resource: {
        id: "abc/abc-12",
        key: "ABC-12",
        board: "abc",
        title: "Title of ABC-12",
        description: "Text of ABC-12",
        status: "In Progress",
        assignee: "Invented Person",
        url: `${SITE}/browse/ABC-12`,
        updatedAt: Date.UTC(2026, 10, 30, 20, 15),
      },
    });
    expect(await getTask("99999")).toEqual({ status: "missing" });
    // After the issue moves to another project within reach, the same numeric ID resolves to the new board/key.
    jira.issues = [{ ...issue("XYZ-42"), id: "100012" }];
    expect(await getTask("100012")).toMatchObject({ status: "found", resource: { id: "xyz/xyz-42", key: "XYZ-42", board: "xyz" } });
  });
});

describe("connection.clearGrants", () => {
  test("drains legacy rows from the deprecated grants table in bounded batches", async () => {
    await t.run(async (ctx) => {
      const held = first(await ctx.db.query("connections").withIndex("by_creation_time").take(256));
      for (let index = 0; index < 5; index += 1) {
        await ctx.db.insert("grants", {
          connection: held._id,
          holder: `workflow:org/reader-${index}`,
          resourceType: "task",
          instance: "*",
          names: "every",
          permission: "read",
        });
      }
    });
    expect(await mutation("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 2, done: false });
    expect(await mutation("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 2, done: false });
    expect(await mutation("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 1, done: true });
    expect(await mutation("connection:clearGrants", {})).toEqual({ deleted: 0, done: true });
    const remaining = await t.run(async (ctx) => ({
      grants: (await ctx.db.query("grants").withIndex("by_creation_time").take(256)).length,
      connections: (await ctx.db.query("connections").withIndex("by_creation_time").take(256)).length,
    }));
    expect(remaining).toEqual({ grants: 0, connections: 1 });
  });
});

describe("a task", () => {
  /** An issue as Jira answers it where it leaves those fields out. */
  const without = (one: FakeIssue, names: ReadonlyArray<string>): FakeIssue => ({ ...one, fields: Rec.filter(one.fields, (_, name) => !names.includes(name)) });
  test("is the board's key, and only the fields a task shows are asked for", async () => {
    jira.issues = [issue("ABC-12")];
    expect(await getTask("ABC/abc-12")).toEqual({
      status: "found",
      resource: {
        id: "abc/abc-12",
        key: "ABC-12",
        board: "abc",
        title: "Title of ABC-12",
        description: "Text of ABC-12",
        status: "In Progress",
        assignee: "Invented Person",
        url: `${SITE}/browse/ABC-12`,
        updatedAt: Date.UTC(2026, 10, 30, 20, 15),
      },
    });
    expect(reads().map(({ path, query: asked }) => ({ path, asked }))).toEqual([
      { path: `/ex/jira/${CLOUD_ID}/rest/api/3/issue/ABC-12`, asked: { fields: "summary,description,status,assignee,updated" } },
    ]);
  });

  test.each([
    { name: "null", one: issue("ABC-1", wire('{"description":null,"assignee":null}')) },
    { name: "left out", one: without(issue("ABC-1"), ["description", "assignee"]) },
    { name: "empty", one: issue("ABC-1", { ...wire('{"assignee":null}'), description: { type: "doc", version: 1, content: [] } }) },
  ])("with its description and assignee $name has neither", async ({ one }) => {
    jira.issues = [one];
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found", resource: wire('{"description":null,"assignee":null}') });
  });

  test("has its description as the text a person reads", async () => {
    const text = (value: string) => ({ type: "text", text: value, marks: [{ type: "strong" }] });
    const paragraph = (...content: ReadonlyArray<unknown>) => ({ type: "paragraph", content });
    const item = (...content: ReadonlyArray<unknown>) => ({ type: "listItem", content });
    jira.issues = [
      issue("ABC-1", {
        description: {
          type: "doc",
          version: 1,
          content: [
            { type: "heading", attrs: { level: 1 }, content: [text("Heading")] },
            paragraph(
              text("One "),
              { type: "mention", attrs: { id: "1", text: "@Someone" } },
              { type: "hardBreak" },
              { type: "emoji", attrs: { shortName: ":smile:" } },
            ),
            paragraph({ type: "inlineCard", attrs: { url: "https://example.com/" } }, text(" "), { type: "status", attrs: { text: "DONE" } }, text(" "), {
              type: "date",
              attrs: { timestamp: "1764460800000" },
            }),
            { type: "bulletList", content: [item(paragraph(text("first"))), item(paragraph(text("second")))] },
            { type: "orderedList", content: [item(paragraph(text("first"))), item(paragraph(text("second")))] },
            {
              type: "table",
              content: [
                {
                  type: "tableRow",
                  content: [
                    { type: "tableHeader", content: [paragraph(text("a"))] },
                    { type: "tableCell", content: [paragraph(text("b"))] },
                  ],
                },
              ],
            },
            { type: "codeBlock", attrs: { language: "ts" }, content: [text("code()")] },
            { type: "mediaSingle", content: [{ type: "media", attrs: { id: "1", alt: "a picture" } }] },
            { type: "panel", content: [paragraph(text("in a panel"))] },
            paragraph({ type: "date", attrs: { timestamp: "not a time" } }, { type: "mention", attrs: { text: 5 } }),
          ],
        },
      }),
    ];
    const Described = Schema.Struct({ resource: Schema.Struct({ description: Schema.String }) });
    expect(reader(Described)(await getTask("abc/abc-1")).resource.description).toBe(
      [
        "Heading",
        "One @Someone",
        ":smile:",
        "https://example.com/ DONE 2025-11-30",
        "- first",
        "- second",
        "1. first",
        "2. second",
        "a | b",
        "code()",
        "a picture",
        "in a panel",
      ].join("\n"),
    );
  });

  test("whose time isn't one, or whose shape isn't Jira's, is refused", async () => {
    for (const one of [issue("ABC-1", { updated: "yesterday" }), without(issue("ABC-1"), ["summary"]), issue("ABC-1", wire('{"status":null}'))]) {
      jira.issues = [one];
      expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    }
  });

  test.each(["abc", "abc/", "/abc-1", "abc/abc-1/comment", "abc/abc", "abc/abc-0", "abc/abc-1?expand=changelog", "abc/../myself", "a b/a b-1", 'abc"/abc"-1'])(
    "named %p is missing, and Jira isn't asked",
    async (id) => {
      expect(["missing", "refused"]).toContain(statusOf(await getTask(id)));
      expect(jira.seen).toEqual([]);
    },
  );
});

describe("a board", () => {
  test("is a Jira project, by its key", async () => {
    expect(await getBoard("ABC")).toEqual({ status: "found", resource: { id: "abc", name: "Alphabet", url: `${SITE}/browse/ABC` } });
    expect(await getBoard("none")).toEqual({ status: "missing" });
  });

  test.each(["", "a", "abc/abc-1", 'abc" or project = "xyz', "../myself", "1abc", "abc-d", "_abc"])(
    "named %p has no task, and Jira isn't asked",
    async (board) => {
      jira.issues = [issue("XYZ-1")];
      jira.projects = [{ id: "502", key: "XYZ", name: "Elsewhere" }];
      expect(await listTasks(board)).toMatchObject({ status: "refused" });
      expect(["missing", "refused"]).toContain(statusOf(await getBoard(board)));
      expect(jira.seen).toEqual([]);
    },
  );

  test("can't be created, and Jira isn't asked", async () => {
    expect(await run("boards:create", { connection, organization: "org", spec: { name: "ABC" } })).toMatchObject({ status: "refused" });
    expect(await Effect.runPromise(jiraSystem(() => ({ api: jira.address, auth: jira.address })).resources.board.create())).toEqual({
      status: "refused",
      reason: "the Jira connector is read only",
    });
    expect(jira.seen).toEqual([]);
  });

  test("with no tasks lists none", async () => {
    expect(await listTasks()).toEqual({ status: "listed", resources: [] });
  });
});

describe("pagination", () => {
  const keys = (count: number) => Array.from({ length: count }, (_, index) => `ABC-${index + 1}`);
  const listed = async () => keysIn(await listTasks());

  test.each([100, 101, 250])("lists all %p tasks, in order", async (count) => {
    jira.issues = keys(count).map((key) => issue(key));
    expect(await listed()).toEqual(keys(count));
  });

  test("goes on when Jira answers with fewer than were asked for", async () => {
    jira.issues = keys(7).map((key) => issue(key));
    jira.mostPerPage = 2;
    expect(await listed()).toEqual(keys(7));
  });

  test("answers a task two pages hold once", async () => {
    jira.issues = ["ABC-1", "ABC-2", "ABC-2", "ABC-3"].map((key) => issue(key));
    jira.mostPerPage = 2;
    expect(await listed()).toEqual(["ABC-1", "ABC-2", "ABC-3"]);
  });

  test.each([
    {
      name: "sends the same page twice",
      break: () => {
        jira.pageLoop = true;
      },
      reason: "same page twice",
    },
    {
      name: "loses the next page",
      break: () => {
        jira.lostPage = true;
      },
      reason: "no next page",
    },
    {
      name: "says it cut the results",
      break: () => {
        jira.maybeWarnings = Option.some(["truncated"]);
      },
      reason: "cut the results",
    },
  ])("is refused, never cut short, when Jira $name", async ({ break: broken, reason }) => {
    jira.issues = keys(4).map((key) => issue(key));
    jira.mostPerPage = 2;
    broken();
    expect(await listTasks()).toMatchObject({ status: "refused", reason: expect.stringContaining(reason) });
  });

  test("is refused, never cut short, for a board longer than one answer holds", async () => {
    const long = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "é".repeat(4 * 1024 * 1024) }] }] };
    jira.issues = [issue("ABC-1", { description: long }), issue("ABC-2", { description: long })];
    expect(await listTasks()).toMatchObject({ status: "refused", reason: expect.stringContaining("more than one answer") });
  });

  test("is refused, never cut short, for a board with more tasks than one answer holds", async () => {
    jira.issues = keys(8001).map((key) => issue(key, wire('{"description":null}')));
    jira.mostPerPage = 100;
    expect(await listTasks()).toMatchObject({ status: "refused", reason: expect.stringContaining("more than one answer") });
  }, 60_000);

  test("lists every board", async () => {
    jira.projects = Array.from({ length: 205 }, (_, index) => ({ id: String(index), key: `B${index + 100}`, name: `Board ${index}` }));
    const Boards = Schema.Struct({ resources: Schema.Array(Schema.Struct({ id: Schema.String })) });
    expect(reader(Boards)(await listBoards()).resources.map(({ id }) => id)).toEqual(jira.projects.map(({ key }) => key.toLowerCase()));
  });

  test("of boards is refused when Jira sends an empty page before the last", async () => {
    jira.projects = Array.from({ length: 205 }, (_, index) => ({ id: String(index), key: `B${index + 100}`, name: `Board ${index}` }));
    jira.emptyPage = true;
    expect(await listBoards()).toMatchObject({ status: "refused", reason: expect.stringContaining("isn't whole") });
  });

  test("of boards is refused when the site has more than one answer holds", async () => {
    jira.projects = Array.from({ length: 8050 }, (_, index) => ({ id: String(index), key: `B${index + 100}`, name: `Board ${index}` }));
    expect(await listBoards()).toMatchObject({ status: "refused", reason: expect.stringContaining("more than 8000") });
  }, 60_000);
});

describe("the sign-in", () => {
  test("is exchanged without a secret, for an account named by its site and person", async () => {
    expect(await connectTo(["*"], "org2")).toMatchObject({
      status: "connected",
      account: { id: `${CLOUD_ID}/account-1`, name: "Invented Account at example.atlassian.net" },
    });
  });

  describe("by the server's own OAuth client", () => {
    const client = {
      clientId: "jive-fixture-client",
      clientSecret: "jive-fixture-only",
      redirectUri: "https://jive-test.convex.site/connectors/oauth/callback",
    };
    const setUp = ({ clientId, clientSecret, redirectUri } = client) => {
      process.env["JIRA_OAUTH_CLIENT_ID"] = clientId;
      process.env["JIRA_OAUTH_CLIENT_SECRET"] = clientSecret;
      process.env["JIRA_OAUTH_REDIRECT_URI"] = redirectUri;
    };
    const brought = { code: CODE, verifier: VERIFIER, redirectUri: client.redirectUri };
    const signIn = (callback = brought) => connectTo(["*"], "server-org", JSON.stringify(callback));
    const endsSoon = (own: string) =>
      t.run(({ db }) => db.patch(Option.getOrThrow(Option.fromNullOr(db.normalizeId("connections", own))), { expiresAt: Date.now() - 1 }));
    const boardsThrough = (own: string) => run("boards:list", { connection: own, organization: "server-org", parent: {} });
    beforeEach(() => {
      jira.maybeServerOAuth = Option.some(client);
      setUp();
    });

    test("accepts only its configured callback and uses that client to refresh and revoke", async () => {
      expect(await signIn({ ...brought, redirectUri: "https://wrong.example/connectors/oauth/callback" })).toMatchObject({ status: "refused" });
      expect(jira.writes).toEqual([]);
      const own = connectedAs(await signIn());
      await endsSoon(own);
      expect(await boardsThrough(own)).toMatchObject({ status: "listed" });
      expect(await run("connection:disconnect", { connection: own, organization: "server-org" })).toEqual({ status: "disconnected" });
      expect(jira.writes).toEqual(["/oauth/token", "/oauth/token", "/oauth/revoke"]);
      for (const { body } of jira.seen.filter(({ method }) => method === "POST"))
        expect(wire(body)).toMatchObject({ client_id: client.clientId, client_secret: client.clientSecret });
    });

    test.each([
      { name: "no id", changes: { clientId: "" } },
      { name: "no secret", changes: { clientSecret: "" } },
      { name: "no callback", changes: { redirectUri: "" } },
      { name: "a callback that is no address", changes: { redirectUri: "callback" } },
      { name: "a callback that isn't HTTPS", changes: { redirectUri: "http://jive-test.convex.site/connectors/oauth/callback" } },
      { name: "a callback with a user", changes: { redirectUri: "https://user@jive-test.convex.site/connectors/oauth/callback" } },
      { name: "a callback with a password", changes: { redirectUri: "https://:pass@jive-test.convex.site/connectors/oauth/callback" } },
      { name: "a callback with a query", changes: { redirectUri: "https://jive-test.convex.site/connectors/oauth/callback?a=b" } },
      { name: "a callback with a fragment", changes: { redirectUri: "https://jive-test.convex.site/connectors/oauth/callback#a" } },
      { name: "a callback on another path", changes: { redirectUri: "https://jive-test.convex.site/other" } },
    ])("is refused while it is set up with $name, and Atlassian isn't asked", async ({ changes }) => {
      const configured = { ...client, ...changes };
      setUp(configured);
      expect(await signIn({ ...brought, redirectUri: configured.redirectUri })).toMatchObject({ status: "refused" });
      expect(jira.seen).toEqual([]);
    });

    test.each([{ verifier: "short" }, { verifier: "v".repeat(129) }, { verifier: `${"v".repeat(43)}~` }])(
      "is refused with the verifier $verifier, and Atlassian isn't asked",
      async ({ verifier }) => {
        expect(await signIn({ ...brought, verifier })).toMatchObject({ status: "refused" });
        expect(jira.seen).toEqual([]);
      },
    );

    test("is neither renewed nor ended once that client is gone, and the connection is kept", async () => {
      const own = connectedAs(await signIn());
      await endsSoon(own);
      jira.seen = [];
      delete process.env["JIRA_OAUTH_CLIENT_SECRET"];
      expect(await boardsThrough(own)).toMatchObject({ status: "refused" });
      expect(await run("connection:disconnect", { connection: own, organization: "server-org" })).toMatchObject({
        status: "refused",
        reason: expect.stringContaining("server OAuth client is unavailable"),
      });
      expect(jira.seen).toEqual([]);
      setUp();
      expect(await run("connection:disconnect", { connection: own, organization: "server-org" })).toEqual({ status: "disconnected" });
    });
  });

  test("of a second account waits for the installing app while accounts are held back", async () => {
    process.env["REQUIRE_ACCOUNT_ACTIVATION"] = "true";
    jira.accountId = "account-9";
    expect(await connectTo(["*"])).toMatchObject({ status: "refused", reason: expect.stringContaining("additional accounts are unavailable") });
    delete process.env["REQUIRE_ACCOUNT_ACTIVATION"];
    expect(await connectTo(["*"])).toMatchObject({ status: "connected" });
  });

  test("is kept as the text every version reads", () => {
    const kept = { accessToken: "a", refreshToken: "b", cloudId: CLOUD_ID, siteUrl: SITE };
    const { tokenOf } = jiraSystem(() => ({ api: jira.address, auth: jira.address }));
    expect(tokenOf(JSON.stringify(kept))).toMatchObject(kept);
    expect(() => tokenOf(JSON.stringify({ ...kept, serverOAuth: false }))).toThrow();
  });

  test("is sealed at rest, and in no function's answer", async () => {
    const stored = JSON.stringify(await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256)));
    const status = JSON.stringify(await query("connection:status", { connection, organization: "org" }));
    for (const text of [stored, status]) expect(text).not.toContain("-token-");
  });

  test("in what Jira answers is refused, whichever of its tokens it is", async () => {
    for (const secret of ["access-token-1", "refresh-token-1"]) {
      jira.issues = [issue("ABC-1", { summary: `holds ${secret}` })];
      expect(JSON.stringify(await getTask("abc/abc-1"))).not.toContain(secret);
      expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    }
  });

  test("that isn't one this connector sealed can't be read", () => {
    const system = jiraSystem(() => ({ api: jira.address, auth: jira.address }));
    for (const blob of ["", "{}", JSON.stringify({ accessToken: "a", refreshToken: "b" })]) expect(() => system.tokenOf(blob)).toThrow();
  });

  test.each([
    { name: "write as well", scope: "read:jira-work read:jira-user write:jira-work offline_access" },
    { name: "administration as well", scope: "read:jira-work read:jira-user manage:jira-project offline_access" },
    { name: "write in place of a read", scope: "read:jira-work write:jira-work offline_access" },
    { name: "less than reading", scope: "read:jira-user offline_access" },
    { name: "reading work only", scope: "read:jira-work offline_access" },
    { name: "nothing", scope: "" },
  ])("that Atlassian lets do $name is ended, and nothing is connected", async ({ scope }) => {
    jira.scope = scope;
    expect(await connectTo(["*"], "org2")).toMatchObject({ status: "refused", reason: expect.stringContaining("other permissions") });
    expect(jira.ended).toEqual(["refresh-token-2"]);
    expect(reads()).toEqual([]);
    expect(await t.run(async (ctx) => (await ctx.db.query("connections").withIndex("by_creation_time").take(256)).length)).toBe(1);
  });

  test.each([
    { name: "a code Atlassian refuses", blob: JSON.stringify({ code: "other", codeVerifier: VERIFIER }) },
    { name: "a verifier that isn't the code's", blob: JSON.stringify({ code: CODE, codeVerifier: "w".repeat(43) }) },
    { name: "something else than a sign-in", blob: JSON.stringify({ code: CODE }) },
    { name: "no JSON", blob: "{" },
  ])("from $name is refused", async ({ blob }) => {
    const answer = await connectTo(["*"], "org2", blob);
    expect(JSON.stringify(answer)).not.toContain(CODE);
    expect(answer).toMatchObject({ status: "refused" });
  });

  test("without a refresh token is refused", async () => {
    jira.noRefreshToken = true;
    expect(await connectTo(["*"], "org2")).toMatchObject({ status: "refused", reason: expect.stringContaining("no refresh token") });
  });

  const site = (id: string) => ({ id, url: SITE, scopes: ["read:jira-work"] });
  test.each([
    { name: "no site", sites: [] },
    { name: "no Jira site", sites: [{ id: CLOUD_ID, url: SITE, scopes: ["read:confluence-content.all"] }] },
    { name: "two Jira sites", sites: [site(CLOUD_ID), site("99999999-2222-3333-4444-555555555555")] },
    { name: "a site whose id is a path", sites: [site("../../oauth")] },
    { name: "a site whose address isn't HTTPS", sites: [{ ...site(CLOUD_ID), url: "javascript:alert(1)" }] },
    { name: "a site whose address is none", sites: [{ ...site(CLOUD_ID), url: "example" }] },
  ])("that reaches $name is ended, and nothing is connected", async ({ sites }) => {
    jira.sites = sites;
    expect(await connectTo(["*"], "org2")).toMatchObject({ status: "refused" });
    expect(jira.ended).toEqual(["refresh-token-2"]);
    expect(reads()).toEqual([]);
  });

  test("of a Jira site beside a site of another product connects the Jira one", async () => {
    jira.sites = [{ id: "99999999-2222-3333-4444-555555555555", url: "https://other.example", scopes: ["read:confluence-content.all"] }, site(CLOUD_ID)];
    expect(await connectTo(["*"], "org2")).toMatchObject({ status: "connected", account: { id: `${CLOUD_ID}/account-1` } });
  });

  test("whose account or site can't be read is ended, and nothing is connected", async () => {
    jira.maybeBroken = Option.some({ status: 500, headers: {} });
    expect(await connectTo(["*"], "org2")).toMatchObject({ status: "refused" });
    jira.maybeBroken = Option.none();
    jira.sitesBroken = true;
    expect(await connectTo(["*"], "org2")).toMatchObject({ status: "refused" });
    expect(jira.ended).toEqual(["refresh-token-2", "refresh-token-3"]);
  });

  test("is sent nowhere but HTTPS or this machine", async () => {
    for (const address of ["http://example.com", "http://127.0.0.1.example.com", "ftp://127.0.0.1", "nothing"]) {
      for (const name of ["JIRA_API_URL", "JIRA_AUTH_URL"] as const) {
        process.env["JIRA_API_URL"] = jira.address;
        process.env["JIRA_AUTH_URL"] = jira.address;
        process.env[name] = address;
        expect(await connectTo(["*"], "org2")).toMatchObject({ status: "refused", reason: expect.stringContaining("isn't HTTPS") });
      }
    }
    expect(jira.seen).toEqual([]);
  });

  test("that takes no redirect sends its token to no other address", async () => {
    const other = new FakeJira();
    jira.maybeBroken = Option.some({ status: 302, headers: { location: `${other.address}/` } });
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    expect(other.seen).toEqual([]);
    await other.stop();
  });

  const due = () =>
    t.run(async (ctx) => {
      for (const one of await ctx.db.query("connections").withIndex("by_creation_time").take(256))
        await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
    });

  test("due to end is renewed once, whoever asks at the same time, and its new refresh token kept", async () => {
    jira.issues = [issue("ABC-1")];
    await due();
    const answers = await Promise.all([1, 2, 3].map(() => getTask("abc/abc-1")));
    expect(answers.map(statusOf)).toEqual(["found", "found", "found"]);
    expect(jira.writes).toEqual(["/oauth/token"]);
    await due();
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    expect(jira.writes).toEqual(["/oauth/token", "/oauth/token"]);
  });

  test("that Atlassian couldn't renew is renewed by the next call, with no wait", async () => {
    jira.issues = [issue("ABC-1")];
    await due();
    jira.tokenBroken = true;
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    jira.tokenBroken = false;
    const askedAt = Date.now();
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    expect(Date.now() - askedAt).toBeLessThan(10_000);
  });

  test("keeps for an hour, which is what Atlassian gives", async () => {
    const { expiresAt } = reader(Schema.Struct({ expiresAt: Schema.Number }))(await query("connection:status", { connection, organization: "org" }));
    expect(expiresAt - Date.now()).toBeGreaterThan(3_500_000);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(3_600_000);
  });

  test("renewed with write beside its read scopes is ended, and nothing is read with it", async () => {
    // The person granted the same app more from somewhere else, which Atlassian says overrides the earlier grant.
    jira.issues = [issue("ABC-1")];
    jira.scope = "read:jira-work read:jira-user write:jira-work offline_access";
    await due();
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused", reason: expect.stringContaining("other permissions") });
    expect(jira.ended).toEqual(["refresh-token-2"]);
    expect(reads()).toEqual([]);
  });

  test("is ended at Atlassian when the connection is", async () => {
    expect(await run("connection:disconnect", { connection, organization: "org" })).toEqual({ status: "disconnected" });
    expect(jira.ended).toEqual(["refresh-token-1"]);
    expect(jira.writes).toEqual(["/oauth/revoke"]);
  });

  test("that can't be ended keeps the connection, to be ended again", async () => {
    jira.revokeBroken = true;
    expect(await run("connection:disconnect", { connection, organization: "org" })).toMatchObject({ status: "refused" });
    expect(await query("connection:status", { connection, organization: "org" })).toMatchObject({ status: "connected" });
  });

  test("of another person on the same site keeps both connections and their reach separate", async () => {
    jira.issues = [issue("ABC-1")];
    expect(await connectTo(["*"])).toMatchObject({ status: "connected", connection });
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    jira.accountId = "account-9";
    const second = connectedAs(await connectTo(["xyz"]));
    expect(second).not.toBe(connection);
    const listed = accountsIn(await query("connection:forOrganization", { organization: "org" }));
    expect(listed.map((entry) => entry.connection).sort()).toEqual([connection, second].sort());
    expect(await query("connection:ofOrganization", { organization: "org" })).toMatchObject({ status: "refused" });
    expect(await run("tasks:get", { connection: second, organization: "org", id: "abc/abc-1" })).toMatchObject({ status: "refused" });
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
  });
});

describe("the account's status", () => {
  const status = async () => first(accountsIn(await query("connection:forOrganization", { organization: "org" }))).status;
  const endsSoon = () =>
    t.run(async (ctx) => {
      for (const one of await ctx.db.query("connections").withIndex("by_creation_time").take(256))
        await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
    });
  beforeEach(() => {
    jira.issues = [issue("ABC-1")];
  });

  test("is expired once Jira refuses the token, until the person signs in again", async () => {
    expect(await status()).toEqual({ _tag: "Connected" });
    jira.endSignIns();
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await status()).toEqual({ _tag: "SignInExpired" });
    expect(await connectTo(["*"])).toMatchObject({ status: "connected", connection });
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test.each([
    { error: "invalid_grant", error_description: "Unknown or invalid refresh token." },
    { error: "unauthorized_client", error_description: "refresh_token is invalid" },
  ])("is expired once Atlassian answers a renewal $error, $error_description", async (refusal) => {
    await endsSoon();
    jira.endSignIns();
    jira.refreshRefusal = refusal;
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await status()).toEqual({ _tag: "SignInExpired" });
  });

  test("stays connected when Atlassian refuses the client, or can't renew", async () => {
    await endsSoon();
    jira.endSignIns();
    jira.refreshRefusal = { error: "unauthorized_client", error_description: "the client may not use this grant" };
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    jira.tokenBroken = true;
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test.each([
    { name: "a missing scope", answer: () => Response.json({ code: 401, message: "Unauthorized; scope does not match" }, { status: 401 }) },
    { name: "a missing permission", answer: () => Response.json({ errorMessages: [JIRA_WROTE] }, { status: 403 }) },
    { name: "a rate limit", answer: () => new Response("", { status: 429, headers: { "retry-after": "30" } }) },
    { name: "an outage", answer: () => new Response("", { status: 503 }) },
  ])("stays connected after $name", async ({ answer }) => {
    jira.maybeEveryCall = Option.some(answer);
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    expect(await status()).toEqual({ _tag: "Connected" });
  });
});
