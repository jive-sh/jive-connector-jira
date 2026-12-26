import { REFRESH_SCOPE, SCOPES } from "./oauth-app";

/** The server renders and completes this OAuth flow when its callback client is configured. */
export const jiraIdentity = {
  system: "jira",
  name: "Jira",
  connectHosts: ["extension"],
  signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] } },
  reach: "account",
  passkeySites: [],
} as const;

export const jiraOAuth = {
  authorizationEndpoint: "https://auth.atlassian.com/authorize",
  scopes: [...SCOPES, REFRESH_SCOPE],
  parameters: { audience: "api.atlassian.com", prompt: "consent" },
} as const;
