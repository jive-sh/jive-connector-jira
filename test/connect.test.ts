import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Array as Arr, Effect, Option, Result, Schema } from "effect";
import type { ConnectFailed, ConnectHost, ConnectPage } from "jive-abstract-connector";
import connect from "../src/connect/index";

const VERIFIER = "verifier-".padEnd(43, "x");
const REDIRECT = "http://127.0.0.1:31415/jiracloud";

/** The extension, as far as this code uses it: it opens one page, and Atlassian then sends the browser somewhere. */
const EXTENSION: { readonly kind: "extension" | "app"; readonly random: ReadonlyArray<string> } = { kind: "extension", random: ["state-value", VERIFIER] };
const host = (answer: string, { kind, random } = EXTENSION) => {
  const opened: Array<URL> = [];
  const filled: Array<unknown> = [];
  const left = random.values();
  const page: ConnectPage = {
    redirectTo: (match) => {
      const url = new URL(answer);
      return match(url) ? Effect.succeed(url) : Effect.fail({ _tag: "ConnectFailed", reason: "never came back" } satisfies ConnectFailed);
    },
    fill: (fields) =>
      Effect.sync(() => {
        filled.push(fields);
      }),
    read: () => Effect.succeed(""),
  };
  const value: ConnectHost = {
    kind,
    canReadPages: true,
    open: (url) =>
      Effect.sync(() => {
        opened.push(new URL(url));
        return page;
      }),
    random: () => Effect.sync(() => Option.getOrThrow(Arr.head([...left.take(1)]))),
  };
  return { value, opened, filled };
};

const run = async (value: ConnectHost) => {
  const result = await Effect.runPromise(Effect.result(connect.run(value)));
  return Result.mapError(result, ({ reason }) => reason);
};
/** Why the sign-in stopped; throws for one that went through. */
const failureOf = async (value: ConnectHost): Promise<string> =>
  Result.match(await run(value), {
    onFailure: (reason) => reason,
    onSuccess: ({ blob }) => {
      throw new Error(`it brought back ${blob}`);
    },
  });
const Brought = Schema.fromJsonString(Schema.Unknown);

describe("Atlassian's sign-in page", () => {
  test("is asked for the read scopes and nothing else, with PKCE, state and its consent page", async () => {
    const { value, opened } = host(`${REDIRECT}?code=c&state=state-value`);
    await run(value);
    expect(opened.length).toBe(1);
    const page = Option.getOrThrow(Arr.head(opened));
    expect(page.origin + page.pathname).toBe("https://auth.atlassian.com/authorize");
    expect(Object.fromEntries(page.searchParams)).toEqual({
      audience: "api.atlassian.com",
      client_id: "bJChVgBQd0aNUPuFZ8YzYBVZz3X4QTe2",
      scope: "read:jira-work read:jira-user offline_access",
      redirect_uri: REDIRECT,
      state: "state-value",
      response_type: "code",
      prompt: "consent",
      code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
      code_challenge_method: "S256",
    });
  });

  test("brings back the one-time code with its verifier, and no token, with nothing filled in for the person", async () => {
    const { value, filled } = host(`${REDIRECT}?code=the-code&state=state-value`);
    const { blob, maybeExpiresAt, refreshable } = Result.getOrThrow(await run(value));
    expect(Schema.decodeSync(Brought)(blob)).toEqual({ code: "the-code", codeVerifier: VERIFIER });
    expect({ maybeExpiresAt, refreshable }).toEqual({ maybeExpiresAt: Option.none(), refreshable: false });
    expect(filled).toEqual([]);
  });

  test.each<{ readonly name: string; readonly query: string; readonly reason: string }>([
    { name: "another sign-in's state", query: "code=c&state=other", reason: "isn't for this sign-in" },
    { name: "no state", query: "code=c", reason: "isn't for this sign-in" },
    { name: "a decline", query: "error=access_denied&state=state-value", reason: "declined" },
    { name: "another refusal, without Atlassian's own words", query: "error=secret-words&state=state-value", reason: "Atlassian refused the sign-in" },
    { name: "a refusal that also carries a code", query: "error=access_denied&code=c&state=state-value", reason: "declined" },
    { name: "no code", query: "state=state-value", reason: "no code" },
    { name: "an empty code", query: "code=&state=state-value", reason: "no code" },
  ])("stops on $name", async ({ query, reason }) => {
    const failure = await failureOf(host(`${REDIRECT}?${query}`).value);
    expect(failure).toContain(reason);
    expect(failure).not.toContain("secret-words");
  });

  test.each([
    { name: "another port", address: "http://127.0.0.1:31416/jiracloud?code=c&state=state-value" },
    { name: "another host", address: "http://127.0.0.1.example.com:31415/jiracloud?code=c&state=state-value" },
    { name: "another path", address: "http://127.0.0.1:31415/other?code=c&state=state-value" },
    { name: "HTTPS", address: "https://127.0.0.1:31415/jiracloud?code=c&state=state-value" },
  ])("takes no code from $name", async ({ address }) => {
    expect(await failureOf(host(address).value)).toBe("never came back");
  });

  test.each([
    { name: "a short verifier", random: ["state-value", "short"] },
    { name: "a verifier that is the state", random: [VERIFIER, VERIFIER] },
    { name: "no state", random: ["", VERIFIER] },
  ])("isn't opened with $name", async ({ random }) => {
    const { value, opened } = host("http://127.0.0.1/", { ...EXTENSION, random });
    expect(await failureOf(value)).toContain("random");
    expect(opened).toEqual([]);
  });

  test("isn't opened in the app, which can't read the address Atlassian answers with", async () => {
    const { value, opened } = host("http://127.0.0.1/", { ...EXTENSION, kind: "app" });
    expect(await failureOf(value)).toContain("extension");
    expect(opened).toEqual([]);
  });
});
