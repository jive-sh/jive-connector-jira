import { Option } from "effect";

/**
 * Runtime-neutral Jira core helpers shared by the Convex adapter and the upcoming Cloudflare Dynamic Worker
 * (`jive-abstract-connector#33`). Contains zero `convex/*` imports and reads no environment variables directly.
 */

export const ATLASSIAN_API_URL = "https://api.atlassian.com";
export const ATLASSIAN_AUTH_URL = "https://auth.atlassian.com";

export interface AtlassianAddresses {
  readonly api: string;
  readonly auth: string;
}

export const ATLASSIAN_PRODUCTION_ADDRESSES: AtlassianAddresses = { api: ATLASSIAN_API_URL, auth: ATLASSIAN_AUTH_URL };

export interface ServerOAuthClient {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
}

const nonEmpty = (maybeValue: Option.Option<string>): Option.Option<string> => Option.filter(maybeValue, (value) => value !== "");

/** Resolves explicit Atlassian API/auth base URLs, defaulting to production `api.atlassian.com` and `auth.atlassian.com`. */
export const atlassianAddressesOf = ({
  maybeApiUrl,
  maybeAuthUrl,
}: {
  readonly maybeApiUrl: Option.Option<string>;
  readonly maybeAuthUrl: Option.Option<string>;
}): AtlassianAddresses => ({
  api: Option.getOrElse(maybeApiUrl, () => ATLASSIAN_API_URL),
  auth: Option.getOrElse(maybeAuthUrl, () => ATLASSIAN_AUTH_URL),
});

/** The callback address as Atlassian compares it; none for one the server doesn't answer on. */
export const callbackAddressOf = (redirectUri: string): Option.Option<string> => {
  if (!URL.canParse(redirectUri)) return Option.none();
  const url = new URL(redirectUri);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/connectors/oauth/callback") {
    return Option.none();
  }
  return Option.some(url.href);
};

/** Constructs a validated server OAuth client from explicit configuration values; none until all fields are valid. */
export const serverOAuthClientFrom = ({
  maybeClientId,
  maybeClientSecret,
  maybeRedirectUri,
}: {
  readonly maybeClientId: Option.Option<string>;
  readonly maybeClientSecret: Option.Option<string>;
  readonly maybeRedirectUri: Option.Option<string>;
}): Option.Option<ServerOAuthClient> =>
  Option.all({
    clientId: nonEmpty(maybeClientId),
    clientSecret: nonEmpty(maybeClientSecret),
    redirectUri: Option.flatMap(nonEmpty(maybeRedirectUri), callbackAddressOf),
  });

/** Redacts any non-empty secret substrings from a text value before surfacing diagnostics. */
export const scrubJiraSecrets = (text: string, secrets: ReadonlyArray<string>): string => {
  let scrubbed = text;
  for (const secret of secrets) {
    if (secret.length > 0) scrubbed = scrubbed.replaceAll(secret, "[REDACTED]");
  }
  return scrubbed;
};
