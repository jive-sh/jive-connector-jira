import { describe, expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import { ATLASSIAN } from "../src/component/jira/http/impl";
import {
  ATLASSIAN_API_URL,
  ATLASSIAN_AUTH_URL,
  ATLASSIAN_PRODUCTION_ADDRESSES,
  atlassianAddressesOf,
  callbackAddressOf,
  scrubJiraSecrets,
  serverOAuthClientFrom,
} from "../src/core/jira";
import { jiraIdentity, jiraOAuth } from "../src/identity";
import {
  JIRA_ALLOWED_HOSTS,
  JIRA_API_HOST,
  JIRA_AUTH_HOST,
  JIRA_WORKER_MANIFEST,
  MAX_WORKER_ALLOWED_HOSTS,
  isAllowedJiraHost,
  isPublicWorkerHostname,
} from "../src/worker-manifest";

const FORBIDDEN_MANIFEST_KEYS = ["bindings", "scriptName", "entrypoint", "readinessPath", "additionalModules"] as const;
const IMPORT_SPECIFIER_PATTERN = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g;
const COMMENT_PATTERN = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

const stripComments = (source: string): string => source.replaceAll(COMMENT_PATTERN, "");

const importSpecifiersOf = (source: string): ReadonlyArray<string> => {
  const specifiers: Array<string> = [];
  for (const match of stripComments(source).matchAll(IMPORT_SPECIFIER_PATTERN)) {
    const maybeSpecifier = Arr.get(match, 1);
    if (Option.isSome(maybeSpecifier)) specifiers.push(maybeSpecifier.value);
  }
  return specifiers;
};

describe("JIRA_WORKER_MANIFEST", () => {
  test("declares the locked Dynamic Worker manifest strictly from Atlassian's API and auth hosts", () => {
    expect(ATLASSIAN).toEqual(ATLASSIAN_PRODUCTION_ADDRESSES);
    expect(JIRA_API_HOST).toBe("api.atlassian.com");
    expect(JIRA_AUTH_HOST).toBe("auth.atlassian.com");
    expect(JIRA_ALLOWED_HOSTS).toEqual(["api.atlassian.com", "auth.atlassian.com"]);
    expect(JIRA_WORKER_MANIFEST).toEqual({
      connector: jiraIdentity.system,
      mainModule: "dist/worker.mjs",
      compatibilityDate: "2026-01-01",
      allowedHosts: ["api.atlassian.com", "auth.atlassian.com"],
      allowDynamicConnectionHost: false,
    });
    expect(JIRA_WORKER_MANIFEST.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const forbidden of FORBIDDEN_MANIFEST_KEYS) {
      expect(Object.hasOwn(JIRA_WORKER_MANIFEST, forbidden)).toBe(false);
    }
  });

  test("covers every upstream Atlassian host used by Jira and rejects customer site hosts and invalid entries", () => {
    const hosts = JIRA_WORKER_MANIFEST.allowedHosts;
    expect(hosts.length).toBeGreaterThanOrEqual(1);
    expect(hosts.length).toBeLessThanOrEqual(MAX_WORKER_ALLOWED_HOSTS);
    expect(new Set(hosts).size).toBe(hosts.length);
    for (const host of hosts) {
      expect(isPublicWorkerHostname(host)).toBe(true);
      expect(host.includes("*")).toBe(false);
    }

    // Every production upstream host referenced by Jira's OAuth and REST layers is covered.
    const upstreamHosts = [
      new URL(ATLASSIAN.api).hostname,
      new URL(ATLASSIAN.auth).hostname,
      jiraIdentity.signIn.declaration.signInHost,
      new URL(jiraOAuth.authorizationEndpoint).hostname,
      jiraOAuth.parameters.audience,
    ];
    for (const host of upstreamHosts) {
      expect(isAllowedJiraHost(host)).toBe(true);
    }

    // Jira Cloud 3LO routes API calls through api.atlassian.com/ex/jira/<cloudId>/..., never directly to *.atlassian.net.
    for (const rejected of [
      "",
      " ",
      "API.ATLASSIAN.COM",
      "*.atlassian.com",
      "*.atlassian.net",
      "acme.atlassian.net",
      "*",
      "localhost",
      "api.localhost",
      "jira.internal",
      "jira.local",
      "127.0.0.1",
      "169.254.169.254",
      "::1",
      "[::1]",
      "https://api.atlassian.com",
      "api.atlassian.com:443",
      "api.atlassian.com/ex/jira",
      "auth.atlassian.com\r\n",
      "evil.example.com",
    ]) {
      expect(isAllowedJiraHost(rejected)).toBe(false);
    }
  });
});

describe("runtime-neutral module boundary", () => {
  test("pure Worker manifest, core helpers, and src/component/jira/** contain zero convex/* or _generated/* imports", async () => {
    const runtimeNeutralModules = [
      "../src/worker-manifest.ts",
      "../src/core/jira.ts",
      "../src/identity.ts",
      "../src/oauth-app.ts",
      "../src/client/index.ts",
      "../src/connect/index.ts",
      "../src/component/credential.ts",
      "../src/component/jira/answers.ts",
      "../src/component/jira/apiPath.ts",
      "../src/component/jira/boards.ts",
      "../src/component/jira/description.ts",
      "../src/component/jira/failure.ts",
      "../src/component/jira/http/impl.ts",
      "../src/component/jira/http/interface.ts",
      "../src/component/jira/keys.ts",
      "../src/component/jira/oauthClient.ts",
      "../src/component/jira/signIn.ts",
      "../src/component/jira/system.ts",
      "../src/component/jira/tasks.ts",
    ] as const;

    for (const relativePath of runtimeNeutralModules) {
      const source = await Bun.file(new URL(relativePath, import.meta.url)).text();
      const specifiers = importSpecifiersOf(source);
      for (const specifier of specifiers) {
        expect(specifier === "convex" || specifier.startsWith("convex/")).toBe(false);
        expect(specifier.includes("_generated")).toBe(false);
      }
    }

    for (const envFreePath of ["../src/worker-manifest.ts", "../src/core/jira.ts"] as const) {
      const source = await Bun.file(new URL(envFreePath, import.meta.url)).text();
      expect(stripComments(source).includes("process.env")).toBe(false);
    }
  });
});

describe("pure Jira core helpers", () => {
  test("atlassianAddressesOf resolves explicit URLs and defaults to production without reading process.env", () => {
    expect(atlassianAddressesOf({ maybeApiUrl: Option.none(), maybeAuthUrl: Option.none() })).toEqual({
      api: ATLASSIAN_API_URL,
      auth: ATLASSIAN_AUTH_URL,
    });
    expect(
      atlassianAddressesOf({
        maybeApiUrl: Option.some("http://127.0.0.1:4100"),
        maybeAuthUrl: Option.some("http://127.0.0.1:4101"),
      }),
    ).toEqual({
      api: "http://127.0.0.1:4100",
      auth: "http://127.0.0.1:4101",
    });
  });

  test("callbackAddressOf and serverOAuthClientFrom validate HTTPS callback URLs and reject incomplete configs", () => {
    expect(callbackAddressOf("https://server.jive.sh/connectors/oauth/callback")).toEqual(Option.some("https://server.jive.sh/connectors/oauth/callback"));
    for (const invalid of [
      "",
      "not-a-url",
      "http://server.jive.sh/connectors/oauth/callback",
      "https://user:pass@server.jive.sh/connectors/oauth/callback",
      "https://server.jive.sh/connectors/oauth/callback?a=1",
      "https://server.jive.sh/connectors/oauth/callback#frag",
      "https://server.jive.sh/other/path",
    ]) {
      expect(callbackAddressOf(invalid)).toEqual(Option.none());
    }

    expect(
      serverOAuthClientFrom({
        maybeClientId: Option.some("client-id"),
        maybeClientSecret: Option.some("client-secret"),
        maybeRedirectUri: Option.some("https://server.jive.sh/connectors/oauth/callback"),
      }),
    ).toEqual(
      Option.some({
        clientId: "client-id",
        clientSecret: "client-secret",
        redirectUri: "https://server.jive.sh/connectors/oauth/callback",
      }),
    );

    expect(
      serverOAuthClientFrom({
        maybeClientId: Option.some(""),
        maybeClientSecret: Option.some("client-secret"),
        maybeRedirectUri: Option.some("https://server.jive.sh/connectors/oauth/callback"),
      }),
    ).toEqual(Option.none());

    expect(
      serverOAuthClientFrom({
        maybeClientId: Option.some("client-id"),
        maybeClientSecret: Option.none(),
        maybeRedirectUri: Option.some("https://server.jive.sh/connectors/oauth/callback"),
      }),
    ).toEqual(Option.none());
  });

  test("scrubJiraSecrets redacts every non-empty secret occurrence", () => {
    expect(scrubJiraSecrets("token=atk-1 refresh=rtk-2 atk-1", ["atk-1", "rtk-2", ""])).toBe("token=[REDACTED] refresh=[REDACTED] [REDACTED]");
    expect(scrubJiraSecrets("clean message", [])).toBe("clean message");
  });
});
