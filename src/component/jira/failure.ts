import { Data, Effect, Option } from "effect";
import { signInExpired, type SignInExpired } from "jive-abstract-connector";

/**
 * Jira couldn't be reached, or refused. The message is what a caller reads: it carries no credential and nothing Jira
 * wrote. `signInExpired` marks Atlassian's own word that it no longer accepts the sign-in: HTTP 401 to a call with the
 * token, unless it says the token lacks a scope, or `invalid_grant` to a renewal
 * (https://developer.atlassian.com/cloud/oauth/getting-started/refresh-tokens/). A missing permission is 403 or 404, and
 * a rate limit 429 (https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/#status-codes), so neither is one.
 */
export class JiraFailure extends Data.TaggedError("SystemFailure")<{ readonly message: string; readonly code?: string; readonly signInExpired?: true }> {
  /** The code as the component reads it. */
  get maybeCode(): Option.Option<string> {
    return Option.fromUndefinedOr(this.code);
  }
}

/** A connection's call, its failure telling the component when the account must sign in again. */
export const ofConnection = <A>(call: Effect.Effect<A, JiraFailure>): Effect.Effect<A, JiraFailure | SignInExpired> =>
  Effect.mapError(call, (failure) => failure.signInExpired === true ? signInExpired : failure);
