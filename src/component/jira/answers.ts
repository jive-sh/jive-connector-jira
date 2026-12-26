import { Option, Schema, type Effect } from "effect";
import { JiraFailure, jiraFailed } from "./failure";
import type { JiraAnswer } from "./http/interface";

export const succeeded = (answer: JiraAnswer): boolean => answer.status >= 200 && answer.status < 300;

/** Never there, or hidden from this account: Jira answers both the same way. */
export const isMissing = (answer: JiraAnswer): boolean => answer.status === 404;

/** Atlassian's gateway answers 401 "Unauthorized; scope does not match" to a good token that lacks the call's scope. */
const lacksScope = ({ status, text }: JiraAnswer): boolean => status === 401 && /scope does not match/i.test(text);

/** Atlassian no longer accepts the token a call was made with. */
const refusesToken = (answer: JiraAnswer): boolean => answer.status === 401 && !lacksScope(answer);

/** Why Jira refused, in this connector's words: what Jira writes in an error can quote a board's own content. */
const reasonOf = (answer: JiraAnswer): string => {
  const { status, maybeRetryAfter } = answer;
  if (lacksScope(answer)) return "the sign-in wasn't given that permission; connect Jira again";
  if (refusesToken(answer)) return "Jira no longer accepts the sign-in; connect Jira again";
  if (status === 403) return "the connected account has no permission for it in Jira";
  if (status === 429) {
    const wait = Option.match(maybeRetryAfter, { onNone: () => "", onSome: (after) => `; it asks to wait ${Number.parseInt(after, 10) || "some"} seconds` });
    return `Jira is limiting how often it is asked${wait}`;
  }
  return "Jira refused";
};

export const unexpected = ({ answer, doing }: { readonly answer: JiraAnswer; readonly doing: string }): JiraFailure =>
  new JiraFailure({ message: `${doing}: ${reasonOf(answer)} (HTTP ${answer.status})`, maybeCode: Option.none(), signInExpired: refusesToken(answer) });

/** Reads a body Atlassian sent, or says it isn't the shape Atlassian documents. */
export function* decoded<S extends Schema.ConstraintDecoder<unknown>>({
  schema,
  answer,
  doing,
}: {
  readonly schema: S;
  readonly answer: JiraAnswer;
  readonly doing: string;
}): Effect.fn.Return<S["Type"], JiraFailure> {
  const maybeBody = Schema.decodeUnknownOption(schema)(answer.text);
  if (Option.isNone(maybeBody)) return yield* jiraFailed(`${doing}: Atlassian's answer isn't in the shape its API documents`);
  return maybeBody.value;
}
