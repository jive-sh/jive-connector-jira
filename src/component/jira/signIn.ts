import { Array as Arr, Effect, Option, Schema, pipe } from "effect";
import { REDIRECT_URI, REFRESH_SCOPE, SCOPES } from "../../oauth-app";
import { credentialFor, READ_ONLY_RESOURCES, type RequestedResource } from "../credential";
import { jiraPath } from "./apiPath";
import { decoded, succeeded, unexpected } from "./answers";
import { JiraFailure, jiraFailed } from "./failure";
import { JiraHttp, type JiraToken } from "./http/interface";
import { clientParameters, serverOAuthClient, type ServerOAuthClient } from "./oauthClient";

/** The sign-in: from the one-time code connect code brought, to the sealed credential, its renewal and its end. */

export interface Credential {
  readonly blob: string;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
}

interface Issued {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
}

const CLOUD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const ConnectBlob = Schema.fromJsonString(Schema.Struct({ code: Schema.String, codeVerifier: Schema.String }));
const CallbackBlob = Schema.fromJsonString(Schema.Struct({ code: Schema.NonEmptyString, verifier: Schema.NonEmptyString, redirectUri: Schema.String }));
const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.String,
    cloudId: Schema.String,
    siteUrl: Schema.String,
    serverOAuth: Schema.OptionFromOptionalKey(Schema.Literal(true)),
  }),
);
const TokenAnswer = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.String,
    refresh_token: Schema.OptionFromOptionalKey(Schema.String),
    expires_in: Schema.Number,
    scope: Schema.String,
  }),
);
const TokenRefusal = Schema.fromJsonString(Schema.Struct({ error: Schema.String, error_description: Schema.OptionFromOptionalKey(Schema.String) }));
/**
 * Atlassian documents `invalid_grant` for a refresh token it no longer takes. Its users also get `unauthorized_client`,
 * the word for a client that may not renew at all, with the description that says it is the token
 * (https://community.developer.atlassian.com/t/getting-error-as-refresh-token-is-invalid-when-trying-to-renew-the-access-token-after-1hr-expiry/61553).
 */
const endsGrant = ({ error, error_description }: typeof TokenRefusal.Type): boolean =>
  error === "invalid_grant" || (error === "unauthorized_client" && Option.contains(error_description, "refresh_token is invalid"));
const Sites = Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, url: Schema.String, scopes: Schema.Array(Schema.String) })));
const Myself = Schema.fromJsonString(Schema.Struct({ accountId: Schema.String, displayName: Schema.String }));

const namesOf = (scope: string): ReadonlyArray<string> => scope.split(/\s+/).filter((name) => name !== "" && name !== REFRESH_SCOPE);

/** Exactly the scopes asked for: fewer can't do what was checked, and more would let the credential do what nobody asked. */
const sameScopes = ({ scope, expected }: { readonly scope: string; readonly expected: ReadonlyArray<string> }): boolean => {
  const given = new Set(namesOf(scope));
  return given.size === expected.length && expected.every((name) => given.has(name));
};

const storedToken = ({ serverOAuth, ...token }: typeof StoredToken.Type): JiraToken => ({ ...token, serverOAuth: Option.isSome(serverOAuth) });
/** What a connection seals, which `tokenOf` reads back. */
const blobOf = ({ accessToken, refreshToken, cloudId, siteUrl, serverOAuth }: JiraToken): string =>
  JSON.stringify({ accessToken, refreshToken, cloudId, siteUrl, ...(serverOAuth ? { serverOAuth } : {}) });

/** The token Jira's own calls carry, out of a sealed blob. Throws on one this connector didn't write, which the gate answers as unreadable. */
export const tokenOf = (blob: string): JiraToken => storedToken(Schema.decodeUnknownSync(StoredToken)(blob));

/** What no answer may hold. */
export const secretsOf = ({ accessToken, refreshToken }: JiraToken): ReadonlyArray<string> => [accessToken, refreshToken];

/** The client a kept sign-in was made with: the server's own, or none for the public one. */
function* clientOf({ serverOAuth }: Pick<JiraToken, "serverOAuth">): Effect.fn.Return<Option.Option<ServerOAuthClient>, JiraFailure> {
  if (!serverOAuth) return Option.none();
  const maybeClient = serverOAuthClient();
  return Option.isSome(maybeClient) ? maybeClient : yield* jiraFailed("Jira's server OAuth client is unavailable");
}

/** Ends this sign-in's refresh token at Atlassian. The access token it came with ends by itself within the hour. */
export function* end({ refreshToken, serverOAuth }: Pick<JiraToken, "refreshToken" | "serverOAuth">): Effect.fn.Return<void, JiraFailure, JiraHttp> {
  const http = yield* JiraHttp;
  const maybeClient = yield* clientOf({ serverOAuth });
  const answer = yield* http.revoke(refreshToken, clientParameters(maybeClient));
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "ending the sign-in" });
}

/**
 * Asks the token endpoint, and keeps a token only when it has exactly the `expected` scopes. Today's sign-in and renewal
 * expect `SCOPES`; a sign-in for requested resources expects `credentialFor`'s scopes (src/component/credential.ts).
 */
function* askForToken({
  form,
  doing,
  maybeClient,
  expected,
}: {
  readonly form: Readonly<Record<string, string>>;
  readonly doing: string;
  readonly maybeClient: Option.Option<ServerOAuthClient>;
  readonly expected: ReadonlyArray<string>;
}): Effect.fn.Return<Issued, JiraFailure, JiraHttp> {
  const http = yield* JiraHttp;
  // Measured before the request, so the expiry is never later than Atlassian's.
  const askedAt = Date.now();
  const answer = yield* http.oauthToken({ ...clientParameters(maybeClient), ...form });
  if (!succeeded(answer)) {
    const maybeRefusal = Schema.decodeUnknownOption(TokenRefusal)(answer.text);
    return yield* new JiraFailure({
      message: `${doing}: Atlassian refused (HTTP ${answer.status}); connect Jira again`,
      maybeCode: Option.none(),
      signInExpired: Option.exists(maybeRefusal, endsGrant),
    });
  }
  const body = yield* decoded({ schema: TokenAnswer, answer, doing });
  if (Option.isNone(body.refresh_token)) {
    return yield* new JiraFailure({
      maybeCode: Option.some("noRefreshToken"),
      message: `${doing}: Atlassian gave no refresh token, so the sign-in can't last; connect Jira again`,
      signInExpired: false,
    });
  }
  const refreshToken = body.refresh_token.value;
  if (!sameScopes({ scope: body.scope, expected })) {
    yield* Effect.ignore(Effect.gen(() => http.revoke(refreshToken, clientParameters(maybeClient))));
    return yield* new JiraFailure({
      maybeCode: Option.some("otherPermissions"),
      message: `${doing}: Atlassian gave other permissions than "${expected.join(" ")}", so the sign-in was ended`,
      signInExpired: false,
    });
  }
  return { accessToken: body.access_token, refreshToken, expiresAt: askedAt + body.expires_in * 1000 };
}

/** The one Jira site the sign-in is for. Atlassian's consent page has the person choose a site; more than one can be no choice of theirs. */
function* site(accessToken: string): Effect.fn.Return<{ readonly cloudId: string; readonly siteUrl: string }, JiraFailure, JiraHttp> {
  const doing = "connecting Jira";
  const http = yield* JiraHttp;
  const answer = yield* http.read({ accessToken, path: ["oauth", "token", "accessible-resources"], query: {} });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const sites = (yield* decoded({ schema: Sites, answer, doing })).filter(({ scopes }) => scopes.includes("read:jira-work"));
  const maybeSite = Arr.head(sites);
  if (Option.isNone(maybeSite)) return yield* jiraFailed(`${doing}: the sign-in reaches no Jira site`);
  const one = maybeSite.value;
  if (sites.length > 1) return yield* jiraFailed(`${doing}: the sign-in reaches ${sites.length} Jira sites, and a connection is for one`);
  if (!CLOUD_ID.test(one.id) || !URL.canParse(one.url) || new URL(one.url).protocol !== "https:")
    return yield* jiraFailed(`${doing}: Atlassian's answer names no Jira site`);
  return { cloudId: one.id, siteUrl: new URL(one.url).origin };
}

/** A sign-in's code as the token endpoint takes it, and the client it was issued to: the server's own, or none for the public one. */
function* authorizationOf({
  blob,
  doing,
}: {
  readonly blob: string;
  readonly doing: string;
}): Effect.fn.Return<{ readonly form: Readonly<Record<string, string>>; readonly maybeClient: Option.Option<ServerOAuthClient> }, JiraFailure> {
  const maybeCallback = Schema.decodeUnknownOption(CallbackBlob)(blob);
  if (Option.isSome(maybeCallback)) {
    const { code, verifier, redirectUri } = maybeCallback.value;
    const maybeClient = serverOAuthClient();
    if (!Option.exists(maybeClient, (registered) => registered.redirectUri === redirectUri) || !/^[A-Za-z0-9_-]{43,128}$/.test(verifier)) {
      return yield* jiraFailed("Jira's server OAuth callback is unavailable");
    }
    return { form: { code, code_verifier: verifier, redirect_uri: redirectUri }, maybeClient };
  }
  const maybeLegacy = Schema.decodeUnknownOption(ConnectBlob)(blob);
  if (Option.isNone(maybeLegacy)) return yield* jiraFailed(`${doing}: Jira did not return a supported authorization`);
  const { code, codeVerifier } = maybeLegacy.value;
  return { form: { code, code_verifier: codeVerifier, redirect_uri: REDIRECT_URI }, maybeClient: Option.none() };
}

export function* exchange({
  blob,
  requested,
}: {
  readonly blob: string;
  readonly requested: ReadonlyArray<RequestedResource>;
}): Effect.fn.Return<
  { readonly credential: Credential; readonly account: { readonly id: string; readonly name: string }; readonly covers: ReadonlyArray<RequestedResource> },
  JiraFailure,
  JiraHttp
> {
  const doing = "connecting Jira";
  const { form, maybeClient } = yield* authorizationOf({ blob, doing });
  const serverOAuth = Option.isSome(maybeClient);
  const { request } = credentialFor({ requested });
  const { accessToken, refreshToken, expiresAt } = yield* askForToken({
    form: { grant_type: "authorization_code", ...form },
    doing,
    expected: request.scopes,
    maybeClient,
  });
  const http = yield* JiraHttp;
  const read = Effect.gen(function* () {
    const { cloudId, siteUrl } = yield* site(accessToken);
    const answer = yield* http.read({ accessToken, path: jiraPath(cloudId, "myself"), query: {} });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const account = yield* decoded({ schema: Myself, answer, doing });
    return { cloudId, siteUrl, account };
  });
  // A connection is stored only with its account and site, so a sign-in without them isn't left behind.
  const { cloudId, siteUrl, account } = yield* pipe(
    read,
    Effect.tapError(() => Effect.ignore(Effect.gen(() => end({ refreshToken, serverOAuth })))),
  );
  return {
    credential: { blob: blobOf({ accessToken, refreshToken, cloudId, siteUrl, serverOAuth }), maybeExpiresAt: Option.some(expiresAt), refreshable: true },
    // The same person on another site is another account: its grants name other boards.
    account: { id: `${cloudId}/${account.accountId}`, name: `${account.displayName} at ${new URL(siteUrl).host}` },
    // Exact scope matching above attests to the two read scopes, which cover both types. The abstract stores the selection.
    covers: READ_ONLY_RESOURCES,
  };
}

/** Atlassian's refresh tokens work once: the answer's replaces the one used. */
export function* refresh({ blob }: { readonly blob: string }): Effect.fn.Return<Credential, JiraFailure, JiraHttp> {
  const doing = "renewing the Jira sign-in";
  const maybePrevious = Option.map(Schema.decodeUnknownOption(StoredToken)(blob), storedToken);
  if (Option.isNone(maybePrevious)) return yield* jiraFailed(`${doing}: the credential has no refresh token`);
  const { cloudId, siteUrl, refreshToken: used, serverOAuth } = maybePrevious.value;
  const maybeClient = yield* clientOf({ serverOAuth });
  const { accessToken, refreshToken, expiresAt } = yield* askForToken({
    form: { grant_type: "refresh_token", refresh_token: used },
    doing,
    expected: SCOPES,
    maybeClient,
  });
  return { blob: blobOf({ accessToken, refreshToken, cloudId, siteUrl, serverOAuth }), maybeExpiresAt: Option.some(expiresAt), refreshable: true };
}
