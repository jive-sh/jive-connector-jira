import { Option, Schema, type Effect } from "effect";
import { reachIncludes, type SystemResolveResult } from "jive-abstract-connector";
import { jiraPath } from "./apiPath";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { found as foundBoard } from "./boards";
import { DocumentNode, textOf } from "./description";
import { jiraFailed, type JiraFailure } from "./failure";
import { JiraHttp, type JiraToken } from "./http/interface";
import { boardId, numericIdOf, projectKeyOf, taskId, taskKeyFromIssueKey, taskKeyOf, type Parts, type TaskKey } from "./keys";

/** What a task has null for where Jira has nothing. */
const encodeOpen = Schema.encodeSync(Schema.Struct({ description: Schema.OptionFromNullOr(Schema.String), assignee: Schema.OptionFromNullOr(Schema.String) }));

type OpenTaskFields = ReturnType<typeof encodeOpen>;

export interface Task {
  readonly id: string;
  readonly key: string;
  readonly board: string;
  readonly title: string;
  readonly status: string;
  readonly description: OpenTaskFields["description"];
  readonly assignee: OpenTaskFields["assignee"];
  readonly url: string;
  readonly updatedAt: number;
}

/** Only what a task shows is asked for, so nothing else of an issue leaves Jira. */
const FIELDS = "summary,description,status,assignee,updated";
const PER_PAGE = 100;
/** What one Convex function can answer with: 8192 values in an array, 16 MiB in all. A longer board is refused, never cut short. */
const MOST_TASKS = 8000;
const MOST_BYTES = 12 * 1024 * 1024;

const Issue = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  fields: Schema.Struct({
    summary: Schema.String,
    description: Schema.OptionFromOptionalNullOr(DocumentNode),
    status: Schema.Struct({ name: Schema.String }),
    assignee: Schema.OptionFromOptionalNullOr(Schema.Struct({ displayName: Schema.String })),
    updated: Schema.String,
  }),
});
const IssueIdentity = Schema.Struct({ id: Schema.String, key: Schema.String });
const IssueIdentityAnswer = Schema.fromJsonString(IssueIdentity);
const IssueAnswer = Schema.fromJsonString(Issue);
const IssuePage = Schema.fromJsonString(
  Schema.Struct({
    issues: Schema.Array(Issue),
    isLast: Schema.OptionFromOptionalKey(Schema.Boolean),
    nextPageToken: Schema.OptionFromOptionalNullOr(Schema.String),
    /** What Jira says when it cut the results. */
    warnings: Schema.OptionFromOptionalNullOr(Schema.Array(Schema.Unknown)),
  }),
);

/** Jira writes "2026-11-30T20:15:00.000+0000", whose offset has no colon as the standard's does. */
const millisecondsOf = (updated: string): number => Date.parse(updated.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));

function* taskOf({
  token,
  key,
  issue,
  doing,
}: {
  readonly token: JiraToken;
  readonly key: TaskKey;
  readonly issue: typeof Issue.Type;
  readonly doing: string;
}): Effect.fn.Return<Task, JiraFailure> {
  const { summary, description, status, assignee, updated } = issue.fields;
  const updatedAt = millisecondsOf(updated);
  if (Number.isNaN(updatedAt)) return yield* jiraFailed(`${doing}: Jira gave a time that isn't one`);
  return {
    id: taskId(key),
    key: issue.key,
    board: boardId(key.project),
    title: summary,
    status: status.name,
    ...encodeOpen({
      description: Option.filter(Option.map(description, textOf), (text) => text !== ""),
      assignee: Option.map(assignee, ({ displayName }) => displayName),
    }),
    url: `${token.siteUrl}/browse/${issue.key}`,
    updatedAt,
  };
}

/** Maps `<projectKey>/<issueKey>` to Jira's lasting numeric issue ID. */
export function* resolve({
  token,
  parts,
  reach,
}: {
  readonly token: JiraToken;
  readonly parts: Parts;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<SystemResolveResult, JiraFailure, JiraHttp> {
  const doing = "resolving the task";
  const maybeKey = taskKeyOf(parts);
  if (Option.isNone(maybeKey)) return { status: "not_found" };
  const key = maybeKey.value;
  if (!reachIncludes(reach, key.project)) return yield* jiraFailed(`the connection doesn't reach "${boardId(key.project)}"`);
  const http = yield* JiraHttp;
  const answer = yield* http.read({ accessToken: token.accessToken, path: jiraPath(token.cloudId, "issue", key.issue), query: { fields: "summary" } });
  if (isMissing(answer)) return { status: "not_found" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const issue = yield* decoded({ schema: IssueIdentityAnswer, answer, doing });
  if (issue.key !== key.issue) return { status: "not_found" };
  const maybeImmutableId = numericIdOf(issue.id);
  if (Option.isNone(maybeImmutableId)) return yield* jiraFailed(`${doing}: Atlassian's answer isn't in the shape its API documents`);
  return { status: "resolved", immutableId: maybeImmutableId.value };
}

/** The issue with this key or numeric Jira ID. Jira answers a moved issue's old key with the issue where it is now, another board's. */
export function* get({
  token,
  id,
  parts,
  reach,
}: {
  readonly token: JiraToken;
  readonly id: string;
  readonly parts: Parts;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: Task } | { readonly status: "missing" }, JiraFailure, JiraHttp> {
  const doing = "reading the task";
  const maybeNumericId = numericIdOf(id);
  if (Option.isSome(maybeNumericId)) {
    const http = yield* JiraHttp;
    const answer = yield* http.read({
      accessToken: token.accessToken,
      path: jiraPath(token.cloudId, "issue", maybeNumericId.value),
      query: { fields: FIELDS },
    });
    if (isMissing(answer)) return { status: "missing" };
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const issue = yield* decoded({ schema: IssueAnswer, answer, doing });
    if (issue.id !== maybeNumericId.value) return { status: "missing" };
    const maybeKey = taskKeyFromIssueKey(issue.key);
    if (Option.isNone(maybeKey)) return yield* jiraFailed(`${doing}: Atlassian's answer isn't in the shape its API documents`);
    const key = maybeKey.value;
    if (!reachIncludes(reach, key.project)) return yield* jiraFailed(`the connection doesn't reach "${boardId(key.project)}"`);
    return { status: "found", resource: yield* taskOf({ token, key, issue, doing }) };
  }
  const maybeKey = taskKeyOf(parts);
  if (Option.isNone(maybeKey)) return { status: "missing" };
  const key = maybeKey.value;
  if (!reachIncludes(reach, key.project)) return yield* jiraFailed(`the connection doesn't reach "${boardId(key.project)}"`);
  const http = yield* JiraHttp;
  const answer = yield* http.read({ accessToken: token.accessToken, path: jiraPath(token.cloudId, "issue", key.issue), query: { fields: FIELDS } });
  if (isMissing(answer)) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const issue = yield* decoded({ schema: IssueAnswer, answer, doing });
  if (issue.key !== key.issue) return { status: "missing" };
  return { status: "found", resource: yield* taskOf({ token, key, issue, doing }) };
}

function* pageOf({
  token,
  project,
  maybePageToken,
  doing,
}: {
  readonly token: JiraToken;
  readonly project: string;
  /** The page to read, by the token Jira gave for it; none for the first. */
  readonly maybePageToken: Option.Option<string>;
  readonly doing: string;
}): Effect.fn.Return<typeof IssuePage.Type, JiraFailure, JiraHttp> {
  const http = yield* JiraHttp;
  const answer = yield* http.read({
    accessToken: token.accessToken,
    path: jiraPath(token.cloudId, "search", "jql"),
    query: {
      jql: `project = "${project}" ORDER BY key ASC`,
      fields: FIELDS,
      maxResults: String(PER_PAGE),
      ...Option.match(maybePageToken, { onNone: () => ({}), onSome: (nextPageToken) => ({ nextPageToken }) }),
    },
  });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const page = yield* decoded({ schema: IssuePage, answer, doing });
  if (Option.exists(page.warnings, (warnings) => warnings.length > 0)) return yield* jiraFailed(`${doing}: Jira cut the results, so the listing isn't whole`);
  return page;
}

/** Every task of one board, in the order of their keys, or a failure: a listing that isn't whole is never answered. */
export function* list({
  token,
  parent,
  reach,
}: {
  readonly token: JiraToken;
  readonly parent: { readonly board: string };
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<ReadonlyArray<Task>, JiraFailure, JiraHttp> {
  const doing = "listing the tasks";
  const maybeProject = projectKeyOf(parent.board);
  // Jira answers a search of a project it hides from this account with no issues, as if the board were empty.
  const maybeBoard = yield* foundBoard({ token, parts: { board: parent.board }, reach });
  if (Option.isNone(maybeProject) || Option.isNone(maybeBoard)) {
    return yield* jiraFailed(`${doing}: there is no such board, or the connected account can't see it`);
  }
  const tasks = new Map<string, Task>();
  const asked = new Set<string>();
  let bytes = 0;
  let maybePageToken = Option.none<string>();
  while (true) {
    const page: typeof IssuePage.Type = yield* pageOf({ token, project: maybeProject.value, maybePageToken, doing });
    for (const issue of page.issues) {
      const maybeKey = taskKeyOf({ board: maybeProject.value, key: issue.key });
      // An issue moved off the board while it is read is no longer its task.
      if (Option.isNone(maybeKey)) continue;
      const task = yield* taskOf({ token, key: maybeKey.value, issue, doing });
      tasks.set(task.id, task);
      bytes += new TextEncoder().encode(JSON.stringify(task)).byteLength;
      if (tasks.size > MOST_TASKS || bytes > MOST_BYTES)
        return yield* jiraFailed(`${doing}: the board has more than one answer can hold, so none are answered`);
    }
    maybePageToken = page.nextPageToken;
    if (Option.isNone(maybePageToken) && Option.contains(page.isLast, false))
      return yield* jiraFailed(`${doing}: Jira gave no next page before the last one, so the listing isn't whole`);
    if (Option.isNone(maybePageToken) || Option.contains(page.isLast, true)) return [...tasks.values()];
    if (asked.has(maybePageToken.value)) return yield* jiraFailed(`${doing}: Jira sent the same page twice, so the listing isn't whole`);
    asked.add(maybePageToken.value);
  }
}
