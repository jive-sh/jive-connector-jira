import { Option, Record as Rec, Schema, type Effect } from "effect";
import { jiraPath } from "./apiPath";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { jiraFailed, type JiraFailure } from "./failure";
import { JiraHttp, type JiraToken } from "./http/interface";
import { boardId, projectKeyOf, type Parts } from "./keys";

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

interface Named {
  readonly token: JiraToken;
  readonly parts: Parts;
  /** Jira's own ids the grants pin; none when a matching grant has no pin. */
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}

/** The project with exactly this key. Jira answers a project's old key with the project, which no grant of the old key names. */
export function* found({ token, parts, maybeImmutableIds }: Named): Effect.fn.Return<Option.Option<Board>, JiraFailure, JiraHttp> {
  const doing = "reading the board";
  const maybeKey = Option.flatMap(Rec.get(parts, "board"), projectKeyOf);
  if (Option.isNone(maybeKey)) return Option.none();
  const http = yield* JiraHttp;
  const answer = yield* http.read({ accessToken: token.accessToken, path: jiraPath(token.cloudId, "project", maybeKey.value), query: {} });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const project = yield* decoded({ schema: ProjectAnswer, answer, doing });
  const isAnother = Option.exists(maybeImmutableIds, (pinned) => !pinned.includes(project.id));
  return project.key === maybeKey.value && !isAnother ? Option.some(boardOf(token, project)) : Option.none();
}

export function* get(
  named: Named,
): Effect.fn.Return<{ readonly status: "found"; readonly resource: Board } | { readonly status: "missing" }, JiraFailure, JiraHttp> {
  const maybeFound = yield* found(named);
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
