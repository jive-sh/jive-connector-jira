import { credentialFor, READ_ONLY_RESOURCES } from "./component/credential";

/**
 * The Jira app of Atlassian's own VS Code extension, as atlassian/atlascode (Apache-2.0) publishes it: a public client
 * that signs in with PKCE and has no secret. The consent page names that extension.
 * https://github.com/atlassian/atlascode/blob/main/src/atlclients/strategyData.ts
 */
export const OAUTH_CLIENT_ID = "bJChVgBQd0aNUPuFZ8YzYBVZz3X4QTe2";

/** The only address the app is registered to answer on. Nothing of ours listens there: the extension reads the address. */
export const REDIRECT_URI = "http://127.0.0.1:31415/jiracloud";

/**
 * What today's sign-in asks for and accepts, all of it reading: `credentialFor`'s scopes for the `read` permission of
 * every resource type (src/component/credential.ts). A sign-in with any other scope is ended instead of kept.
 */
export const SCOPES: ReadonlyArray<string> = credentialFor({ requested: READ_ONLY_RESOURCES }).request.scopes;

/** Asks for a refresh token. It isn't something the token may do, so it isn't compared with `SCOPES`. */
export const REFRESH_SCOPE = "offline_access";
