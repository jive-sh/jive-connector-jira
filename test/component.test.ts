import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Effect } from "effect";
import { READ_ONLY_RESOURCES } from "../src/component/credential";
import schema from "../src/component/schema";
import { jiraSystem } from "../src/component/jira/system";
import { jiraHttpLayer } from "../src/component/jira/http/impl";
import { JiraHttp } from "../src/component/jira/http/interface";
import { BROUGHT, CLOUD_ID, CODE, FakeJira, JIRA_WROTE, SITE, VERIFIER, issue } from "./fake-jira";

/** The component's own functions on an in-memory Convex: the check in front of Jira, and Jira behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/boards.ts": () => import("../src/component/boards"),
  "/convex/tasks.ts": () => import("../src/component/tasks"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "JIRA_API_URL", "JIRA_AUTH_URL", "JIRA_OAUTH_CLIENT_ID", "JIRA_OAUTH_CLIENT_SECRET", "JIRA_OAUTH_REDIRECT_URI"] as const;
const before = new Map(ENVIRONMENT.map((name) => [name, process.env[name]]));
const CALLER = { holder: "workflow:org/reader", organization: "org" };

let jira: FakeJira;
let t: TestConvex<typeof schema>;
let connection: string;

const run = (name: string, args: Record<string, unknown>) => t.action(makeFunctionReference<"action">(name), args);
const query = (name: string, args: Record<string, unknown>) => t.query(makeFunctionReference<"query">(name), args);
const connectTo = (reach: ReadonlyArray<string>, organization = "org", blob = BROUGHT) =>
  run("connection:connect", { requested: [...READ_ONLY_RESOURCES], organization, reach: [...reach], blob });
const allow = (grants: ReadonlyArray<{ readonly resourceType: string; readonly instance: string; readonly permission: string; readonly immutableId?: string }>) =>
  t.mutation(makeFunctionReference<"mutation">("connection:allow"), { connection, organization: "org", holder: CALLER.holder, grants: [...grants] });
const readTasks = (instance = "*") => ({ resourceType: "task", instance, permission: "read" });
const readBoards = (instance = "*") => ({ resourceType: "board", instance, permission: "read" });
const getTask = (id: string) => run("tasks:get", { connection, caller: CALLER, id });
const listTasks = (board = "abc") => run("tasks:list", { connection, caller: CALLER, parent: { board } });
const getBoard = (id: string) => run("boards:get", { connection, caller: CALLER, id });
const listBoards = () => run("boards:list", { connection, caller: CALLER, parent: {} });
/** Requests to Jira's own API, not those of the sign-in. */
const reads = () => jira.seen.filter(({ path }) => path.startsWith("/ex/"));

const useConnection = async (reach: ReadonlyArray<string>) => {
  const answer = await connectTo(reach);
  if (answer.status !== "connected") throw new Error(JSON.stringify(answer));
  connection = answer.connection;
  jira.seen = [];
  jira.ended = [];
};

beforeEach(async () => {
  jira?.stop();
  jira = new FakeJira();
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  process.env["JIRA_API_URL"] = jira.address;
  process.env["JIRA_AUTH_URL"] = jira.address;
  t = convexTest(schema, modules);
  await useConnection(["*"]);
});
afterAll(() => {
  jira?.stop();
  for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});

const WRITES = [
  { name: "boards:update", args: { id: "abc", changes: { name: "Other" } } },
  { name: "boards:remove", args: { id: "abc" } },
  { name: "tasks:create", args: { spec: { board: "ABC", title: "New" } } },
  { name: "tasks:update", args: { id: "abc/abc-1", changes: { title: "Other" } } },
  { name: "tasks:update", args: { id: "abc/abc-1", changes: { status: "Done" } } },
  { name: "tasks:remove", args: { id: "abc/abc-1" } },
];

describe("requested resources", () => {
  test("warns about the dropped board on replacement and keeps only the checked task", async () => {
    const requested = READ_ONLY_RESOURCES.filter(({ resourceType }) => resourceType === "task");
    const replacing = { connection, organization: "org" };
    const offers = await query("connection:offers", {});
    const board = offers.find((item: { resourceType: string }) => item.resourceType === "board");
    expect(board).toMatchObject({ permissions: ["read"] });
    const base = await query("connection:request", { requested });
    expect(base).toMatchObject({ status: "ready", request: { scopes: ["read:jira-work", "read:jira-user"], parameters: {} } });
    expect(await query("connection:request", { requested, replacing })).toEqual({
      ...base,
      warning: `${base.warning} If you replace this sign-in, you’ll lose access to ${board.label}.`,
    });

    expect(await run("connection:connect", { requested, organization: "org", reach: ["*"], blob: BROUGHT }))
      .toMatchObject({ status: "connected", connection });
    expect(await query("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection, resources: requested }]);
    await allow([readBoards(), readTasks()]);
    jira.issues = [issue("ABC-1")];
    expect(await getBoard("abc")).toEqual({ status: "refused", reason: `${board.label} isn't enabled on this connection` });
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
  });

  test("keeps both read types available on a pre-redesign connection", async () => {
    await t.run(async (ctx) => {
      const [row] = await ctx.db.query("connections").collect();
      await ctx.db.patch(row!._id, { resources: undefined });
    });
    expect(await query("connection:forOrganization", { organization: "org" }))
      .toMatchObject([{ connection, resources: READ_ONLY_RESOURCES }]);
  });

  test("connection.schema describes the read-only task-board provider", async () => {
    expect(await query("connection:schema", {})).toEqual([
      expect.objectContaining({
        provider: "task-board",
        resourceTypes: [
          expect.objectContaining({ name: "board", module: "boards", permissions: ["read"] }),
          expect.objectContaining({ name: "task", module: "tasks", permissions: ["read"] }),
        ],
      }),
    ]);
  });
});

describe("read only", () => {
  test("no connection has a grant of write to give", async () => {
    expect(await query("connection:types", {})).toEqual([
      { provider: "task-board", type: "board", permissions: ["read"] },
      { provider: "task-board", type: "task", permissions: ["read"] },
    ]);
    for (const resourceType of ["board", "task"]) {
      await expect(allow([{ resourceType, instance: "*", permission: "write" }])).rejects.toThrow("no permission \"write\"");
    }
  });

  test.each(WRITES)("$name is refused to a holder of every read grant, and Jira isn't asked", async ({ name, args }) => {
    jira.issues = [issue("ABC-1")];
    await allow([readTasks(), readBoards()]);
    expect(await run(name, { connection, caller: CALLER, ...args })).toMatchObject({ status: "refused", reason: expect.stringContaining("no grant of \"write\"") });
    expect(jira.seen).toEqual([]);
  });

  // `allow` gives nobody write. This is what stands behind it if a grant of it were ever stored.
  test.each(WRITES)("$name says the connector is read only even to a stored grant of write, and Jira isn't asked", async ({ name, args }) => {
    jira.issues = [issue("ABC-1")];
    await t.run(async (ctx) => {
      const [held] = await ctx.db.query("connections").collect();
      for (const resourceType of ["board", "task"]) await ctx.db.insert("grants", { connection: held!._id, holder: CALLER.holder, resourceType, instance: "*", names: "every", permission: "write" });
    });
    expect(await run(name, { connection, caller: CALLER, ...args })).toEqual({ status: "refused", reason: "the Jira connector is read only" });
    expect(jira.seen).toEqual([]);
  });

  test("a status transition is refused by the Jira code itself, and Jira isn't asked", async () => {
    const system = jiraSystem(() => ({ api: jira.address, auth: jira.address }));
    expect(await Effect.runPromise(system.resources.task.update())).toEqual({ status: "refused", reason: "the Jira connector is read only" });
    expect(jira.seen).toEqual([]);
  });

  test("every request a read makes of Jira is a GET", async () => {
    jira.issues = [issue("ABC-1")];
    await allow([readTasks(), readBoards()]);
    await getTask("abc/abc-1");
    await listTasks();
    await getBoard("abc");
    await listBoards();
    expect(reads().length).toBeGreaterThanOrEqual(5);
    expect(jira.writes).toEqual([]);
  });

  test("no job gets a credential", async () => {
    await allow([readTasks("abc/abc-1")]);
    expect(await run("connection:issue", {
      connection, caller: CALLER, grant: readTasks("abc/abc-1"),
      job: { repository: { id: "1", owner: "org", name: "site" }, environment: "latest", step: "deploy", idToken: "some-token" },
    })).toMatchObject({ status: "refused" });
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
    await Effect.runPromise(Effect.gen(function* () {
      const http = yield* JiraHttp;
      yield* http.read({ accessToken: "fake-access-token", path: ["ex", "jira", CLOUD_ID, "rest", "api", "3", "issue", "ABC-1/other?fields=*#fragment"] });
    }).pipe(Effect.provide(jiraHttpLayer({ api: jira.address, auth: jira.address }))));
    expect(jira.seen).toHaveLength(1);
    expect(jira.seen[0]).toMatchObject({
      path: `/ex/jira/${CLOUD_ID}/rest/api/3/issue/ABC-1%2Fother%3Ffields%3D*%23fragment`,
      query: {},
    });
  });
});

describe("a permission missing", () => {
  test("in the holder's grants refuses every read, and Jira isn't asked", async () => {
    jira.issues = [issue("ABC-1")];
    for (const read of [() => getTask("abc/abc-1"), () => listTasks(), () => getBoard("abc"), listBoards]) expect(await read()).toMatchObject({ status: "refused" });
    expect(jira.seen).toEqual([]);
  });

  test("a grant on one task reads that task and no other, and lists nothing", async () => {
    jira.issues = [issue("ABC-1"), issue("ABC-2")];
    await allow([readTasks("ABC/ABC-1")]);
    expect(await getTask("abc/ABC-1")).toMatchObject({ status: "found" });
    jira.seen = [];
    expect(await getTask("abc/abc-2")).toMatchObject({ status: "refused" });
    expect(await listTasks()).toMatchObject({ status: "refused" });
    expect(jira.seen).toEqual([]);
  });

  test("a grant on boards reads no task", async () => {
    jira.issues = [issue("ABC-1")];
    await allow([readBoards()]);
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    expect(jira.seen).toEqual([]);
  });

  test("in Jira, on one task: the task is missing, as Jira says", async () => {
    await allow([readTasks()]);
    expect(await getTask("abc/abc-1")).toEqual({ status: "missing" });
  });

  test("in Jira, on a board: listing it is refused, not answered as empty", async () => {
    jira.projects = [];
    await allow([readTasks()]);
    expect(await listTasks()).toMatchObject({ status: "refused", reason: expect.stringContaining("can't see it") });
  });

  test.each<{ readonly status: number; readonly reason: string; readonly headers?: Readonly<Record<string, string>> }>([
    { status: 401, reason: "sign in again" },
    { status: 403, reason: "has no permission" },
    { status: 500, reason: "Jira refused (HTTP 500)" },
    { status: 302, reason: "Jira refused (HTTP 302)", headers: { location: "https://example.com/" } },
    { status: 429, reason: "wait 30 seconds", headers: { "retry-after": "30" } },
    { status: 429, reason: "limiting how often" },
  ])("in Jira, as HTTP $status, says so without Jira's own words", async ({ status, reason, headers }) => {
    jira.broken = { status, ...(headers === undefined ? {} : { headers }) };
    await allow([readTasks(), readBoards()]);
    for (const read of [() => getTask("abc/abc-1"), () => listTasks(), () => getBoard("abc"), listBoards]) {
      const answer = await read();
      // Read first: Bun's toMatchObject puts the matcher in place of the reason it matched.
      expect(JSON.stringify(answer)).not.toContain(JIRA_WROTE);
      expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining(reason) });
    }
  });
});

describe("the connection's reach", () => {
  test("refuses a board outside it, whatever the grant", async () => {
    await useConnection(["abc"]);
    jira.issues = [issue("ABC-1"), issue("XYZ-1")];
    await allow([readTasks(), readBoards()]);
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    jira.seen = [];
    expect(await getTask("xyz/xyz-1")).toMatchObject({ status: "refused" });
    expect(await listTasks("xyz")).toMatchObject({ status: "refused" });
    expect(await getBoard("xyz")).toMatchObject({ status: "refused" });
    expect(jira.seen).toEqual([]);
  });

  test("isn't passed by another board's task under an allowed board's name", async () => {
    await useConnection(["abc"]);
    jira.issues = [issue("XYZ-1")];
    await allow([readTasks()]);
    expect(await getTask("abc/xyz-1")).toEqual({ status: "missing" });
    expect(jira.seen).toEqual([]);
  });

  test("isn't passed by a task moved to another board", async () => {
    await useConnection(["abc"]);
    jira.issues = [issue("XYZ-1")];
    jira.moved.set("ABC-1", "XYZ-1");
    await allow([readTasks()]);
    expect(await getTask("abc/abc-1")).toEqual({ status: "missing" });
  });

  test("isn't passed by a board's former key", async () => {
    await useConnection(["old"]);
    jira.renamedProjects.set("OLD", "ABC");
    jira.issues = [issue("ABC-1")];
    await allow([readTasks(), readBoards()]);
    expect(await getBoard("old")).toEqual({ status: "missing" });
    expect(await listTasks("old")).toMatchObject({ status: "refused" });
  });

  test("isn't passed by a task of another board in a search's answer", async () => {
    await useConnection(["abc"]);
    jira.issues = [issue("ABC-1"), issue("XYZ-1")];
    jira.searchIgnoresProject = true;
    await allow([readTasks()]);
    expect((await listTasks()).resources.map(({ key }: { readonly key: string }) => key)).toEqual(["ABC-1"]);
  });
});

describe("a task", () => {
  test("is the board's key, and only the fields a task shows are asked for", async () => {
    jira.issues = [issue("ABC-12")];
    await allow([readTasks()]);
    expect(await getTask("ABC/abc-12")).toEqual({
      status: "found",
      resource: {
        id: "abc/abc-12", key: "ABC-12", board: "abc", title: "Title of ABC-12", description: "Text of ABC-12", status: "In Progress",
        assignee: "Invented Person", url: `${SITE}/browse/ABC-12`, updatedAt: Date.UTC(2026, 10, 30, 20, 15),
      },
    });
    expect(reads().map(({ path, query: asked }) => ({ path, asked }))).toEqual([
      { path: `/ex/jira/${CLOUD_ID}/rest/api/3/issue/ABC-12`, asked: { fields: "summary,description,status,assignee,updated" } },
    ]);
  });

  test.each([
    { name: "null", fields: { description: null, assignee: null } },
    { name: "left out", fields: { description: undefined, assignee: undefined } },
    { name: "empty", fields: { description: { type: "doc", version: 1, content: [] }, assignee: null } },
  ])("with its description and assignee $name has neither", async ({ fields }) => {
    jira.issues = [issue("ABC-1", fields)];
    await allow([readTasks()]);
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found", resource: { description: null, assignee: null } });
  });

  test("has its description as the text a person reads", async () => {
    const text = (value: string) => ({ type: "text", text: value, marks: [{ type: "strong" }] });
    const paragraph = (...content: ReadonlyArray<unknown>) => ({ type: "paragraph", content });
    const item = (...content: ReadonlyArray<unknown>) => ({ type: "listItem", content });
    jira.issues = [issue("ABC-1", {
      description: {
        type: "doc", version: 1, content: [
          { type: "heading", attrs: { level: 1 }, content: [text("Heading")] },
          paragraph(text("One "), { type: "mention", attrs: { id: "1", text: "@Someone" } }, { type: "hardBreak" }, { type: "emoji", attrs: { shortName: ":smile:" } }),
          paragraph({ type: "inlineCard", attrs: { url: "https://example.com/" } }, text(" "), { type: "status", attrs: { text: "DONE" } }, text(" "), { type: "date", attrs: { timestamp: "1764460800000" } }),
          { type: "bulletList", content: [item(paragraph(text("first"))), item(paragraph(text("second")))] },
          { type: "orderedList", content: [item(paragraph(text("first"))), item(paragraph(text("second")))] },
          { type: "table", content: [{ type: "tableRow", content: [{ type: "tableHeader", content: [paragraph(text("a"))] }, { type: "tableCell", content: [paragraph(text("b"))] }] }] },
          { type: "codeBlock", attrs: { language: "ts" }, content: [text("code()")] },
          { type: "mediaSingle", content: [{ type: "media", attrs: { id: "1", alt: "a picture" } }] },
          { type: "panel", content: [paragraph(text("in a panel"))] },
          paragraph({ type: "date", attrs: { timestamp: "not a time" } }, { type: "mention", attrs: { text: 5 } }),
        ],
      },
    })];
    await allow([readTasks()]);
    expect((await getTask("abc/abc-1")).resource.description).toBe([
      "Heading", "One @Someone", ":smile:", "https://example.com/ DONE 2025-11-30", "- first", "- second", "1. first", "2. second", "a | b", "code()", "a picture", "in a panel",
    ].join("\n"));
  });

  test("whose time isn't one, or whose shape isn't Jira's, is refused", async () => {
    await allow([readTasks()]);
    for (const fields of [{ updated: "yesterday" }, { summary: undefined }, { status: null }]) {
      jira.issues = [issue("ABC-1", fields)];
      expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    }
  });

  test.each([
    "abc", "abc/", "/abc-1", "abc/abc-1/comment", "abc/abc", "abc/abc-0", "abc/abc-1?expand=changelog", "abc/../myself", "a b/a b-1", "abc\"/abc\"-1",
  ])("named %p is missing, and Jira isn't asked", async (id) => {
    await allow([readTasks()]);
    expect(["missing", "refused"]).toContain((await getTask(id)).status);
    expect(jira.seen).toEqual([]);
  });

  test("a grant pins by Jira's own id is found only while it is that issue", async () => {
    jira.issues = [issue("ABC-1")];
    await allow([{ ...readTasks("abc/abc-1"), immutableId: "10001" }]);
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    jira.issues = [{ ...issue("ABC-1"), id: "99999" }];
    expect(await getTask("abc/abc-1")).toEqual({ status: "missing" });
  });
});

describe("multiple pinned grants", () => {
  test("either task pin applies, and an unpinned grant allows a replacement", async () => {
    jira.issues = [issue("ABC-1")];
    await allow([
      { ...readTasks("abc/abc-1"), immutableId: "different" },
      { ...readTasks("abc/abc-1"), immutableId: "10001" },
    ]);
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    jira.issues = [{ ...issue("ABC-1"), id: "99999" }];
    expect(await getTask("abc/abc-1")).toEqual({ status: "missing" });
    await allow([readTasks("abc/abc-1")]);
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
  });

  test("either board pin applies, and an unpinned grant allows a replacement", async () => {
    await allow([
      { ...readBoards("abc"), immutableId: "different" },
      { ...readBoards("abc"), immutableId: "501" },
    ]);
    expect(await getBoard("abc")).toMatchObject({ status: "found" });
    jira.projects = [{ id: "999", key: "ABC", name: "Another" }];
    expect(await getBoard("abc")).toEqual({ status: "missing" });
    await allow([readBoards("abc")]);
    expect(await getBoard("abc")).toMatchObject({ status: "found" });
  });
});

describe("a board", () => {
  test("is a Jira project, by its key", async () => {
    await allow([readBoards()]);
    expect(await getBoard("ABC")).toEqual({ status: "found", resource: { id: "abc", name: "Alphabet", url: `${SITE}/browse/ABC` } });
    expect(await getBoard("none")).toEqual({ status: "missing" });
  });

  test.each(["", "a", "abc/abc-1", "abc\" or project = \"xyz", "../myself", "1abc", "abc-d", "_abc"])("named %p has no task, and Jira isn't asked", async (board) => {
    jira.issues = [issue("XYZ-1")];
    jira.projects = [{ id: "502", key: "XYZ", name: "Elsewhere" }];
    await allow([readTasks(), readBoards()]);
    expect(await listTasks(board)).toMatchObject({ status: "refused" });
    expect(["missing", "refused"]).toContain((await getBoard(board)).status);
    expect(jira.seen).toEqual([]);
  });

  test("a grant pins by Jira's own id is found only while it is that project", async () => {
    await allow([{ ...readBoards("abc"), immutableId: "501" }]);
    expect(await getBoard("abc")).toMatchObject({ status: "found" });
    jira.projects = [{ id: "999", key: "ABC", name: "Another" }];
    expect(await getBoard("abc")).toEqual({ status: "missing" });
  });

  test("can't be created, whatever the grants, and Jira isn't asked", async () => {
    await t.run(async (ctx) => {
      const [held] = await ctx.db.query("connections").collect();
      await ctx.db.insert("grants", { connection: held!._id, holder: CALLER.holder, resourceType: "board", instance: "*", names: "every", permission: "write" });
    });
    expect(await run("boards:create", { connection, caller: CALLER, spec: { name: "ABC" } })).toMatchObject({ status: "refused" });
    expect(await Effect.runPromise(jiraSystem(() => ({ api: jira.address, auth: jira.address })).resources.board.create())).toEqual({ status: "refused", reason: "the Jira connector is read only" });
    expect(jira.seen).toEqual([]);
  });

  test("with no tasks lists none", async () => {
    await allow([readTasks()]);
    expect(await listTasks()).toEqual({ status: "listed", resources: [] });
  });
});

describe("pagination", () => {
  const keys = (count: number) => Array.from({ length: count }, (_, index) => `ABC-${index + 1}`);
  const listed = async () => (await listTasks()).resources.map(({ key }: { readonly key: string }) => key);

  test.each([100, 101, 250])("lists all %p tasks, in order", async (count) => {
    jira.issues = keys(count).map((key) => issue(key));
    await allow([readTasks()]);
    expect(await listed()).toEqual(keys(count));
  });

  test("goes on when Jira answers with fewer than were asked for", async () => {
    jira.issues = keys(7).map((key) => issue(key));
    jira.mostPerPage = 2;
    await allow([readTasks()]);
    expect(await listed()).toEqual(keys(7));
  });

  test("answers a task two pages hold once", async () => {
    jira.issues = ["ABC-1", "ABC-2", "ABC-2", "ABC-3"].map((key) => issue(key));
    jira.mostPerPage = 2;
    await allow([readTasks()]);
    expect(await listed()).toEqual(["ABC-1", "ABC-2", "ABC-3"]);
  });

  test.each([
    { name: "sends the same page twice", break: () => { jira.pageLoop = true; }, reason: "same page twice" },
    { name: "loses the next page", break: () => { jira.lostPage = true; }, reason: "no next page" },
    { name: "says it cut the results", break: () => { jira.warnings = ["truncated"]; }, reason: "cut the results" },
  ])("is refused, never cut short, when Jira $name", async ({ break: broken, reason }) => {
    jira.issues = keys(4).map((key) => issue(key));
    jira.mostPerPage = 2;
    broken();
    await allow([readTasks()]);
    expect(await listTasks()).toMatchObject({ status: "refused", reason: expect.stringContaining(reason) });
  });

  test("is refused, never cut short, for a board longer than one answer holds", async () => {
    const long = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "é".repeat(4 * 1024 * 1024) }] }] };
    jira.issues = [issue("ABC-1", { description: long }), issue("ABC-2", { description: long })];
    await allow([readTasks()]);
    expect(await listTasks()).toMatchObject({ status: "refused", reason: expect.stringContaining("more than one answer") });
  });

  test("is refused, never cut short, for a board with more tasks than one answer holds", async () => {
    jira.issues = keys(8001).map((key) => issue(key, { description: null }));
    jira.mostPerPage = 100;
    await allow([readTasks()]);
    expect(await listTasks()).toMatchObject({ status: "refused", reason: expect.stringContaining("more than one answer") });
  }, 60_000);

  test("lists every board", async () => {
    jira.projects = Array.from({ length: 205 }, (_, index) => ({ id: String(index), key: `B${index + 100}`, name: `Board ${index}` }));
    await allow([readBoards()]);
    expect((await listBoards()).resources.map(({ id }: { readonly id: string }) => id)).toEqual(jira.projects.map(({ key }) => key.toLowerCase()));
  });

  test("of boards is refused when Jira sends an empty page before the last", async () => {
    jira.projects = Array.from({ length: 205 }, (_, index) => ({ id: String(index), key: `B${index + 100}`, name: `Board ${index}` }));
    jira.emptyPage = true;
    await allow([readBoards()]);
    expect(await listBoards()).toMatchObject({ status: "refused", reason: expect.stringContaining("isn't whole") });
  });

  test("of boards is refused when the site has more than one answer holds", async () => {
    jira.projects = Array.from({ length: 8050 }, (_, index) => ({ id: String(index), key: `B${index + 100}`, name: `Board ${index}` }));
    await allow([readBoards()]);
    expect(await listBoards()).toMatchObject({ status: "refused", reason: expect.stringContaining("more than 8000") });
  }, 60_000);
});

describe("the sign-in", () => {
  test("is exchanged without a secret, for an account named by its site and person", async () => {
    expect(await connectTo(["*"], "org2")).toMatchObject({ status: "connected", account: { id: `${CLOUD_ID}/account-1`, name: "Invented Account at example.atlassian.net" } });
  });

  test("server OAuth accepts only its configured callback and uses that client to refresh and revoke", async () => {
    const client = { clientId: "jive-fixture-client", clientSecret: "jive-fixture-only", redirectUri: "https://jive-test.convex.site/connectors/oauth/callback" };
    jira.serverOAuth = client;
    process.env["JIRA_OAUTH_CLIENT_ID"] = client.clientId;
    process.env["JIRA_OAUTH_CLIENT_SECRET"] = client.clientSecret;
    process.env["JIRA_OAUTH_REDIRECT_URI"] = client.redirectUri;
    try {
      const blob = (redirectUri: string) => JSON.stringify({ code: CODE, verifier: VERIFIER, redirectUri });
      expect(await connectTo(["*"], "server-org", blob("https://wrong.example/connectors/oauth/callback"))).toMatchObject({ status: "refused" });
      expect(jira.writes).toEqual([]);
      const result = await connectTo(["*"], "server-org", blob(client.redirectUri));
      expect(result.status).toBe("connected");
      await t.run(async ({ db }) => {
        const id = db.normalizeId("connections", result.connection);
        if (id === null) throw new Error("Expected a stored connection");
        await db.patch(id, { expiresAt: Date.now() - 1 });
      });
      await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
        connection: result.connection, organization: "server-org", holder: CALLER.holder, grants: [readBoards()],
      });
      await run("boards:list", { connection: result.connection, caller: { ...CALLER, organization: "server-org" }, parent: {} });
      expect(await run("connection:disconnect", { connection: result.connection, organization: "server-org" })).toEqual({ status: "disconnected" });
      expect(jira.writes).toEqual(["/oauth/token", "/oauth/token", "/oauth/revoke"]);
    } finally {
      for (const name of ENVIRONMENT.slice(3)) delete process.env[name];
    }
  });

  test("is sealed at rest, and in no function's answer", async () => {
    const stored = JSON.stringify(await t.run(async (ctx) => await ctx.db.query("connections").collect()));
    const status = JSON.stringify(await query("connection:status", { connection, organization: "org" }));
    for (const text of [stored, status]) expect(text).not.toContain("-token-");
  });

  test("in what Jira answers is refused, whichever of its tokens it is", async () => {
    await allow([readTasks()]);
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
    expect(await t.run(async (ctx) => (await ctx.db.query("connections").collect()).length)).toBe(1);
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
    jira.broken = { status: 500 };
    expect(await connectTo(["*"], "org2")).toMatchObject({ status: "refused" });
    jira.broken = null;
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
    jira.broken = { status: 302, headers: { location: `${other.address}/` } };
    await allow([readTasks()]);
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    expect(other.seen).toEqual([]);
    other.stop();
  });

  const due = () => t.run(async (ctx) => { for (const one of await ctx.db.query("connections").collect()) await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 }); });

  test("due to end is renewed once, whoever asks at the same time, and its new refresh token kept", async () => {
    jira.issues = [issue("ABC-1")];
    await allow([readTasks()]);
    await due();
    const answers = await Promise.all([1, 2, 3].map(() => getTask("abc/abc-1")));
    expect(answers.map(({ status }) => status)).toEqual(["found", "found", "found"]);
    expect(jira.writes).toEqual(["/oauth/token"]);
    await due();
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    expect(jira.writes).toEqual(["/oauth/token", "/oauth/token"]);
  });

  test("that Atlassian couldn't renew is renewed by the next call, with no wait", async () => {
    jira.issues = [issue("ABC-1")];
    await allow([readTasks()]);
    await due();
    jira.tokenBroken = true;
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    jira.tokenBroken = false;
    const askedAt = Date.now();
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    expect(Date.now() - askedAt).toBeLessThan(10_000);
  });

  test("keeps for an hour, which is what Atlassian gives", async () => {
    const { expiresAt } = await query("connection:status", { connection, organization: "org" });
    expect(expiresAt - Date.now()).toBeGreaterThan(3_500_000);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(3_600_000);
  });

  test("renewed with write beside its read scopes is ended, and nothing is read with it", async () => {
    // The person granted the same app more from somewhere else, which Atlassian says overrides the earlier grant.
    jira.issues = [issue("ABC-1")];
    jira.scope = "read:jira-work read:jira-user write:jira-work offline_access";
    await allow([readTasks()]);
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

  test("of another person on the same site keeps both connections and their grants separate", async () => {
    jira.issues = [issue("ABC-1")];
    await allow([readTasks()]);
    expect(await connectTo(["*"])).toMatchObject({ status: "connected", connection });
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
    jira.accountId = "account-9";
    const second = await connectTo(["*"]);
    expect(second).toMatchObject({ status: "connected" });
    expect(second.connection).not.toBe(connection);
    const listed: Array<{ connection: string }> = await query("connection:forOrganization", { organization: "org" });
    expect(listed.map((entry) => entry.connection).sort()).toEqual([connection, second.connection].sort());
    expect(await query("connection:ofOrganization", { organization: "org" })).toMatchObject({ status: "refused" });
    expect(await run("tasks:get", { connection: second.connection, caller: CALLER, id: "abc/abc-1" })).toMatchObject({ status: "refused" });
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "found" });
  });
});

describe("the account's status", () => {
  const status = async () => (await query("connection:forOrganization", { organization: "org" }))[0].status;
  const endsSoon = () => t.run(async (ctx) => {
    for (const one of await ctx.db.query("connections").collect()) await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
  });
  beforeEach(async () => {
    jira.issues = [issue("ABC-1")];
    await allow([readTasks()]);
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
    { name: "a rate limit", answer: () => new Response(null, { status: 429, headers: { "retry-after": "30" } }) },
    { name: "an outage", answer: () => new Response(null, { status: 503 }) },
  ])("stays connected after $name", async ({ answer }) => {
    jira.everyCall = answer;
    expect(await getTask("abc/abc-1")).toMatchObject({ status: "refused" });
    expect(await status()).toEqual({ _tag: "Connected" });
  });
});
