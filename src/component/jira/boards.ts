import { Option, Record as Rec, Schema, type Effect } from "effect";
import { reachIncludes, type SystemResolveResult } from "jive-abstract-connector";
import { jiraPath } from "./apiPath";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { jiraFailed, type JiraFailure } from "./failure";
import { JiraHttp, type JiraToken } from "./http/interface";
import { boardId, numericIdOf, projectKeyOf, type Parts } from "./keys";

/** A board is a Jira project: every issue belongs to exactly one, and its key is what people name it by. */
export interface Board {
  readonly id: string;
  readonly name: string;
  readonly url: string;
}

const PER_PAGE = 100;
/** More than a site has any use for; past it the listing is refused rather than cut short. */
const MOST_BOARDS = 8000;

const Project = Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String });
const ProjectAnswer = Schema.fromJsonString(Project);
const ProjectPage = Schema.fromJsonString(Schema.Struct({ isLast: Schema.Boolean, values: Schema.Array(Project) }));

const boardOf = (token: JiraToken, { key, name }: typeof Project.Type): Board => ({ id: boardId(key), name, url: `${token.siteUrl}/browse/${key}` });

function* fetchProject({
  token,
  projectIdOrKey,
  doing,
}: {
  readonly token: JiraToken;
  readonly projectIdOrKey: string;
  readonly doing: string;
}): Effect.fn.Return<Option.Option<typeof Project.Type>, JiraFailure, JiraHttp> {
  const http = yield* JiraHttp;
  const answer = yield* http.read({ accessToken: token.accessToken, path: jiraPath(token.cloudId, "project", projectIdOrKey), query: {} });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  return Option.some(yield* decoded({ schema: ProjectAnswer, answer, doing }));
}

interface Named {
  readonly token: JiraToken;
  readonly parts: Parts;
  readonly reach: ReadonlyArray<string>;
}

/** The project with exactly this key. Jira answers a project's old key with the project, which isn't the board named by the old key. */
export function* found({ token, parts, reach }: Named): Effect.fn.Return<Option.Option<Board>, JiraFailure, JiraHttp> {
  const doing = "reading the board";
  const maybeKey = Option.flatMap(Rec.get(parts, "board"), projectKeyOf);
  if (Option.isNone(maybeKey)) return Option.none();
  if (!reachIncludes(reach, maybeKey.value)) return yield* jiraFailed(`the connection doesn't reach "${boardId(maybeKey.value)}"`);
  const maybeProject = yield* fetchProject({ token, projectIdOrKey: maybeKey.value, doing });
  if (Option.isNone(maybeProject)) return Option.none();
  const project = maybeProject.value;
  if (project.key !== maybeKey.value) return Option.none();
  if (!reachIncludes(reach, project.key)) return yield* jiraFailed(`the connection doesn't reach "${boardId(project.key)}"`);
  return Option.some(boardOf(token, project));
}

/** Maps a Jira project key to Jira's lasting numeric project ID. */
export function* resolve({ token, parts, reach }: Named): Effect.fn.Return<SystemResolveResult, JiraFailure, JiraHttp> {
  const doing = "resolving the board";
  const maybeKey = Option.flatMap(Rec.get(parts, "board"), projectKeyOf);
  if (Option.isNone(maybeKey)) return { status: "not_found" };
  if (!reachIncludes(reach, maybeKey.value)) return yield* jiraFailed(`the connection doesn't reach "${boardId(maybeKey.value)}"`);
  const maybeProject = yield* fetchProject({ token, projectIdOrKey: maybeKey.value, doing });
  if (Option.isNone(maybeProject)) return { status: "not_found" };
  const project = maybeProject.value;
  if (project.key !== maybeKey.value) return { status: "not_found" };
  if (!reachIncludes(reach, project.key)) return yield* jiraFailed(`the connection doesn't reach "${boardId(project.key)}"`);
  const maybeImmutableId = numericIdOf(project.id);
  if (Option.isNone(maybeImmutableId)) return yield* jiraFailed(`${doing}: Atlassian's answer isn't in the shape its API documents`);
  return { status: "resolved", immutableId: maybeImmutableId.value };
}

export function* get(
  input: Named & { readonly id: string },
): Effect.fn.Return<{ readonly status: "found"; readonly resource: Board } | { readonly status: "missing" }, JiraFailure, JiraHttp> {
  const { token, id, parts, reach } = input;
  const doing = "reading the board";
  const maybeNumericId = numericIdOf(id);
  if (Option.isSome(maybeNumericId)) {
    const maybeProject = yield* fetchProject({ token, projectIdOrKey: maybeNumericId.value, doing });
    if (Option.isNone(maybeProject)) return { status: "missing" };
    const project = maybeProject.value;
    if (project.id !== maybeNumericId.value) return { status: "missing" };
    if (Option.isNone(projectKeyOf(project.key))) return yield* jiraFailed(`${doing}: Atlassian's answer isn't in the shape its API documents`);
    if (!reachIncludes(reach, project.key)) return yield* jiraFailed(`the connection doesn't reach "${boardId(project.key)}"`);
    return { status: "found", resource: boardOf(token, project) };
  }
  const maybeFound = yield* found({ token, parts, reach });
  return Option.isSome(maybeFound) ? { status: "found", resource: maybeFound.value } : { status: "missing" };
}

export function* list({ token }: { readonly token: JiraToken }): Effect.fn.Return<ReadonlyArray<Board>, JiraFailure, JiraHttp> {
  const doing = "listing the boards";
  const http = yield* JiraHttp;
  const boards: Array<Board> = [];
  while (true) {
    const answer = yield* http.read({
      accessToken: token.accessToken,
      path: jiraPath(token.cloudId, "project", "search"),
      query: { startAt: String(boards.length), maxResults: String(PER_PAGE), orderBy: "key" },
    });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const page = yield* decoded({ schema: ProjectPage, answer, doing });
    boards.push(...page.values.map((project) => boardOf(token, project)));
    if (boards.length > MOST_BOARDS) return yield* jiraFailed(`${doing}: the site has more than ${MOST_BOARDS}, so none are answered`);
    if (page.isLast) return boards;
    if (page.values.length === 0) return yield* jiraFailed(`${doing}: Jira sent an empty page before the last one, so the listing isn't whole`);
  }
}
