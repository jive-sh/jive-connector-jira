import { Option, pipe } from "effect";

export interface ServerOAuthClient {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
}

/** A variable's value; none when it isn't set, or is empty. */
const setting = (name: "JIRA_OAUTH_CLIENT_ID" | "JIRA_OAUTH_CLIENT_SECRET" | "JIRA_OAUTH_REDIRECT_URI"): Option.Option<string> =>
  Option.filter(Option.fromUndefinedOr(process.env[name]), (value) => value !== "");

/** The callback address as Atlassian compares it; none for one the server doesn't answer on. */
const callbackAddress = (redirectUri: string): Option.Option<string> => {
  if (!URL.canParse(redirectUri)) return Option.none();
  const url = new URL(redirectUri);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/connectors/oauth/callback")
    return Option.none();
  return Option.some(url.href);
};

/** The server's own OAuth client; none until it is set up whole. */
export const serverOAuthClient = (): Option.Option<ServerOAuthClient> =>
  Option.all({
    clientId: setting("JIRA_OAUTH_CLIENT_ID"),
    clientSecret: setting("JIRA_OAUTH_CLIENT_SECRET"),
    redirectUri: pipe(setting("JIRA_OAUTH_REDIRECT_URI"), Option.flatMap(callbackAddress)),
  });

/** What the server's client signs in with; nothing for the public client. */
export const clientParameters = (maybeClient: Option.Option<ServerOAuthClient>): Record<string, string> =>
  Option.match(maybeClient, { onNone: () => ({}), onSome: ({ clientId, clientSecret }) => ({ client_id: clientId, client_secret: clientSecret }) });
