import type { ConnectorIdentity } from "jive-abstract-connector";
import { REFRESH_SCOPE, SCOPES } from "./oauth-app";

/** The server renders and completes this OAuth flow when its callback client is configured. */
export const jiraIdentity = {
  system: "jira",
  name: "Jira",
  connectHosts: ["extension"],
  signIn: {
    _tag: "Offered",
    canonicalType: "account",
    label: "Atlassian account",
    description: "Sign in with your Atlassian account via OAuth.",
    declaration: {
      signInHost: "auth.atlassian.com",
      inputs: [],
      steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
    },
  },
  reach: "account",
  passkeySites: [],
} as const satisfies ConnectorIdentity & { readonly connectHosts: ReadonlyArray<string> };

export const jiraOAuth = {
  authorizationEndpoint: "https://auth.atlassian.com/authorize",
  scopes: [...SCOPES, REFRESH_SCOPE],
  parameters: { audience: "api.atlassian.com", prompt: "consent" },
} as const;
