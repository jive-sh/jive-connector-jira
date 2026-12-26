import { Effect, Option } from "effect";
import type { Connect, ConnectFailed, ConnectHost } from "jive-abstract-connector";
import { jiraIdentity } from "../identity";
import { OAUTH_CLIENT_ID, REDIRECT_URI, REFRESH_SCOPE, SCOPES } from "../oauth-app";

const AUTHORIZE = "https://auth.atlassian.com/authorize";
/** RFC 7636's alphabet and lengths for a PKCE verifier. */
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

const failed = (reason: string): ConnectFailed => ({ _tag: "ConnectFailed", reason });

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const sha256 = (text: string): Effect.Effect<Uint8Array> =>
  Effect.map(
    Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
    (digest) => new Uint8Array(digest),
  );

const isRedirect = (url: URL): boolean => `${url.origin}${url.pathname}` === REDIRECT_URI;

/**
 * Signs in to Atlassian with the read scopes only. Atlassian's page asks the person, and nothing here answers for them.
 * It brings back Atlassian's one-time code, never a token: the component exchanges it with the PKCE verifier, so a token
 * first exists there. The code is useless to anything that sees it without the verifier.
 */
function* signIn(host: ConnectHost): Effect.fn.Return<string, ConnectFailed> {
  if (host.kind !== "extension")
    return yield* Effect.fail(failed("Jira is connected from the Jive extension, which can read the address Atlassian sends the browser back to"));
  const state = yield* host.random();
  const codeVerifier = yield* host.random();
  if (!PKCE_VERIFIER.test(codeVerifier) || state === codeVerifier || state === "")
    return yield* Effect.fail(failed("the extension gave no usable random value"));
  const challenge = toBase64Url(yield* sha256(codeVerifier));

  const address = new URL(AUTHORIZE);
  for (const [name, value] of Object.entries({
    audience: "api.atlassian.com",
    client_id: OAUTH_CLIENT_ID,
    scope: [...SCOPES, REFRESH_SCOPE].join(" "),
    redirect_uri: REDIRECT_URI,
    state,
    response_type: "code",
    // Atlassian always shows its consent page, so each sign-in is the person's own click.
    prompt: "consent",
    code_challenge: challenge,
    code_challenge_method: "S256",
  }))
    address.searchParams.set(name, value);

  const page = yield* host.open(address.href);
  const answer = yield* page.redirectTo(isRedirect);
  const brought = (name: string): Option.Option<string> => Option.fromNullOr(answer.searchParams.get(name));
  if (!Option.contains(brought("state"), state)) return yield* Effect.fail(failed("the answer isn't for this sign-in, so it wasn't used"));
  const maybeRefusal = brought("error");
  if (Option.isSome(maybeRefusal))
    return yield* Effect.fail(
      failed(maybeRefusal.value === "access_denied" ? "the sign-in was declined on Atlassian's page" : "Atlassian refused the sign-in"),
    );
  const maybeCode = brought("code");
  if (Option.isNone(maybeCode) || maybeCode.value === "") return yield* Effect.fail(failed("Atlassian sent no code back"));
  return JSON.stringify({ code: maybeCode.value, codeVerifier });
}

export const connect: Connect = {
  hosts: jiraIdentity.connectHosts,
  run: (host) =>
    Effect.map(
      Effect.gen(() => signIn(host)),
      (blob) => ({ blob, maybeExpiresAt: Option.none(), refreshable: false }),
    ),
};

export default connect;
