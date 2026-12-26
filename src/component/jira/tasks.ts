import { Option, Schema, type Effect } from "effect";
import { jiraPath } from "./apiPath";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { found as foundBoard } from "./boards";
import { DocumentNode, textOf } from "./description";
import { JiraFailure } from "./failure";
import { JiraHttp, type JiraToken } from "./http/interface";
import { boardId, projectKeyOf, taskId, taskKeyOf, type Parts, type TaskKey } from "./keys";

export interface Task {
  readonly id: string;
  readonly key: string;
  readonly board: string;
  readonly title: string;
  readonly description: string | null;
  readonly status: string;
  readonly assignee: string | null;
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
    description: Schema.optionalKey(Schema.NullOr(DocumentNode)),
    status: Schema.Struct({ name: Schema.String }),
    assignee: Schema.optionalKey(Schema.NullOr(Schema.Struct({ displayName: Schema.String }))),
    updated: Schema.String,
  }),
});
const IssueAnswer = Schema.fromJsonString(Issue);
const IssuePage = Schema.fromJsonString(Schema.Struct({
  issues: Schema.Array(Issue),
  isLast: Schema.optionalKey(Schema.Boolean),
  nextPageToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** What Jira says when it cut the results. */
  warnings: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown))),
}));

/** Jira writes "2026-11-30T20:15:00.000+0000", whose offset has no colon as the standard's does. */
const millisecondsOf = (updated: string): number => Date.parse(updated.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));

function* taskOf({ token, key, issue, doing }: {
  readonly token: JiraToken;
  readonly key: TaskKey;
  readonly issue: typeof Issue.Type;
  readonly doing: string;
}): Effect.fn.Return<Task, JiraFailure> {
  const { summary, description, status, assignee, updated } = issue.fields;
  const updatedAt = millisecondsOf(updated);
  if (Number.isNaN(updatedAt)) return yield* new JiraFailure({ message: `${doing}: Jira gave a time that isn't one` });
  const text = description === undefined || description === null ? "" : textOf(description);
  return {
    id: taskId(key),
    key: issue.key,
    board: boardId(key.project),
    title: summary,
    description: text === "" ? null : text,
    status: status.name,
    assignee: assignee?.displayName ?? null,
    url: `${token.siteUrl}/browse/${issue.key}`,
    updatedAt,
  };
}

/** The issue with exactly this key. Jira answers a moved issue's old key with the issue where it is now, another board's. */
export function* get({ token, parts, maybeImmutableIds }: {
  readonly token: JiraToken;
  readonly parts: Parts;
  /** Jira's own ids the grants pin; none when a matching grant has no pin. */
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: Task } | { readonly status: "missing" }, JiraFailure, JiraHttp> {
  const doing = "reading the task";
  const maybeKey = taskKeyOf(parts);
  if (Option.isNone(maybeKey)) return { status: "missing" };
  const key = maybeKey.value;
  const http = yield* JiraHttp;
  const answer = yield* http.read({ accessToken: token.accessToken, path: jiraPath(token.cloudId, "issue", key.issue), query: { fields: FIELDS } });
  if (isMissing(answer)) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const issue = yield* decoded({ schema: IssueAnswer, answer, doing });
  if (issue.key !== key.issue || Option.exists(maybeImmutableIds, (pinned) => !pinned.includes(issue.id))) return { status: "missing" };
  return { status: "found", resource: yield* taskOf({ token, key, issue, doing }) };
}

function* pageOf({ token, project, pageToken, doing }: {
  readonly token: JiraToken;
  readonly project: string;
  readonly pageToken: string | null;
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
      ...(pageToken === null ? {} : { nextPageToken: pageToken }),
    },
  });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const page = yield* decoded({ schema: IssuePage, answer, doing });
  if ((page.warnings ?? []).length > 0) return yield* new JiraFailure({ message: `${doing}: Jira cut the results, so the listing isn't whole` });
  return page;
}

/** Every task of one board, in the order of their keys, or a failure: a listing that isn't whole is never answered. */
export function* list({ token, parent }: { readonly token: JiraToken; readonly parent: { readonly board: string } }): Effect.fn.Return<ReadonlyArray<Task>, JiraFailure, JiraHttp> {
  const doing = "listing the tasks";
  const maybeProject = projectKeyOf(parent.board);
  // Jira answers a search of a project it hides from this account with no issues, as if the board were empty.
  const maybeBoard = yield* foundBoard({ token, parts: { board: parent.board }, maybeImmutableIds: Option.none() });
  if (Option.isNone(maybeProject) || Option.isNone(maybeBoard)) {
    return yield* new JiraFailure({ message: `${doing}: there is no such board, or the connected account can't see it` });
  }
  const tasks = new Map<string, Task>();
  const asked = new Set<string>();
  let bytes = 0;
  let pageToken: string | null = null;
  while (true) {
    const page: typeof IssuePage.Type = yield* pageOf({ token, project: maybeProject.value, pageToken, doing });
    for (const issue of page.issues) {
      const maybeKey = taskKeyOf({ board: maybeProject.value, key: issue.key });
      // An issue moved off the board while it is read is no longer its task.
      if (Option.isNone(maybeKey)) continue;
      const task = yield* taskOf({ token, key: maybeKey.value, issue, doing });
      tasks.set(task.id, task);
      bytes += new TextEncoder().encode(JSON.stringify(task)).byteLength;
      if (tasks.size > MOST_TASKS || bytes > MOST_BYTES) return yield* new JiraFailure({ message: `${doing}: the board has more than one answer can hold, so none are answered` });
    }
    const next: string | null = page.nextPageToken ?? null;
    if (next === null && page.isLast === false) return yield* new JiraFailure({ message: `${doing}: Jira gave no next page before the last one, so the listing isn't whole` });
    if (next === null || page.isLast === true) return [...tasks.values()];
    if (asked.has(next)) return yield* new JiraFailure({ message: `${doing}: Jira sent the same page twice, so the listing isn't whole` });
    asked.add(next);
    pageToken = next;
  }
}
