import { Option } from "effect";
import { serverOAuthClientFrom, type ServerOAuthClient } from "../../core/jira";

export type { ServerOAuthClient };

/** A variable's value; none when it isn't set, or is empty. */
const setting = (name: "JIRA_OAUTH_CLIENT_ID" | "JIRA_OAUTH_CLIENT_SECRET" | "JIRA_OAUTH_REDIRECT_URI"): Option.Option<string> =>
  Option.filter(Option.fromUndefinedOr(process.env[name]), (value) => value !== "");

/** The server's own OAuth client; none until it is set up whole. */
export const serverOAuthClient = (): Option.Option<ServerOAuthClient> =>
  serverOAuthClientFrom({
    maybeClientId: setting("JIRA_OAUTH_CLIENT_ID"),
    maybeClientSecret: setting("JIRA_OAUTH_CLIENT_SECRET"),
    maybeRedirectUri: setting("JIRA_OAUTH_REDIRECT_URI"),
  });

/** What the server's client signs in with; nothing for the public client. */
export const clientParameters = (maybeClient: Option.Option<ServerOAuthClient>): Record<string, string> =>
  Option.match(maybeClient, { onNone: () => ({}), onSome: ({ clientId, clientSecret }) => ({ client_id: clientId, client_secret: clientSecret }) });
