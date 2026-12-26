/**
 * What a Jira sign-in is asked for, from the resource types a person checks. Every scope here is a classic scope of
 * Atlassian's OAuth 2.0 (3LO), which Atlassian recommends over granular ones where available:
 * https://developer.atlassian.com/cloud/jira/platform/scopes-for-oauth-2-3LO-and-forge-apps/
 * Each call's scope is the one Jira's REST API v3 reference gives under "OAuth 2.0 scopes required":
 * https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/
 *
 * Kept free of runtime imports so the extension and the component can use the same request.
 */

/** One resource type of one provider, as the connector page's checkbox names it. `provider` is the kind, "task-board". */
export interface RequestedResource {
  readonly provider: string;
  readonly resourceType: string;
}

/** What Atlassian's consent page is asked for. `offline_access`, which only asks for a refresh token, is added by the sign-in. */
export interface CredentialRequest {
  readonly scopes: ReadonlyArray<JiraScope>;
}

export interface CredentialForRequested {
  readonly request: CredentialRequest;
  /** What a person reads before signing in: what the new credential can do. */
  readonly warning: string;
}

/** The classic scopes this connector can ask for, in the order a request names them, with what each lets a sign-in do. */
const JIRA_SCOPES = [
  { scope: "read:jira-work", canDo: "read every project and issue the account can see" },
  { scope: "read:jira-user", canDo: "read the names and email addresses of the site's people" },
  { scope: "write:jira-work", canDo: "create, change and delete issues and comment on them as that person" },
  { scope: "manage:jira-project", canDo: "change project settings and archive projects" },
] as const;

export type JiraScope = (typeof JIRA_SCOPES)[number]["scope"];

const PROVIDER = "task-board";
/** Both legacy OAuth clients asked for the same read scopes. */
export const READ_ONLY_RESOURCES = [
  { provider: PROVIDER, resourceType: "board" },
  { provider: PROVIDER, resourceType: "task" },
] as const;

type Permission = "read" | "write";
const PERMISSIONS: ReadonlyArray<Permission> = ["read", "write"];

interface JiraCall {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly scope: JiraScope;
}

interface FunctionCalls {
  /** The permission the task-board provider's `requires` gives the function. */
  readonly requires: Permission;
  /** Every Jira call the function makes, or would make once written. */
  readonly calls: ReadonlyArray<JiraCall>;
}

type ResourceType = "board" | "task";
type FunctionName = "create" | "get" | "list" | "update" | "remove";

/**
 * Each function of each resource type and the Jira calls behind it. Today only `get` and `list` are written
 * (src/component/jira/boards.ts, tasks.ts); every other function answers "the Jira connector is read only"
 * (src/component/jira/system.ts) and the connector declares no `write` for `connection.allow` to grant.
 */
const FUNCTIONS: { readonly [Type in ResourceType]: { readonly [Name in FunctionName]: FunctionCalls } } = {
  board: {
    /** The provider's board spec has no project key, so the gate has no board ID to authorize. */
    create: { requires: "write", calls: [] },
    get: { requires: "read", calls: [{ method: "GET", path: "/rest/api/3/project/{projectIdOrKey}", scope: "read:jira-work" }] },
    list: { requires: "read", calls: [{ method: "GET", path: "/rest/api/3/project/search", scope: "read:jira-work" }] },
    /** A board's only change is its name. */
    update: { requires: "write", calls: [{ method: "PUT", path: "/rest/api/3/project/{projectIdOrKey}", scope: "manage:jira-project" }] },
    /**
     * Archiving uses project administration. Deleting it (`DELETE /rest/api/3/project/{projectIdOrKey}`) would need
     * `manage:jira-configuration`, which covers administration of the whole site.
     */
    remove: { requires: "write", calls: [{ method: "POST", path: "/rest/api/3/project/{projectIdOrKey}/archive", scope: "manage:jira-project" }] },
  },
  task: {
    create: {
      requires: "write",
      calls: [
        { method: "GET", path: "/rest/api/3/issue/createmeta/{projectIdOrKey}/issuetypes", scope: "read:jira-work" },
        { method: "POST", path: "/rest/api/3/issue", scope: "write:jira-work" },
      ],
    },
    get: { requires: "read", calls: [{ method: "GET", path: "/rest/api/3/issue/{issueIdOrKey}", scope: "read:jira-work" }] },
    list: {
      requires: "read",
      calls: [
        { method: "GET", path: "/rest/api/3/project/{projectIdOrKey}", scope: "read:jira-work" },
        { method: "GET", path: "/rest/api/3/search/jql", scope: "read:jira-work" },
      ],
    },
    /** A title or description is an edit; a status is a transition. */
    update: {
      requires: "write",
      calls: [
        { method: "PUT", path: "/rest/api/3/issue/{issueIdOrKey}", scope: "write:jira-work" },
        { method: "GET", path: "/rest/api/3/issue/{issueIdOrKey}/transitions", scope: "read:jira-work" },
        { method: "POST", path: "/rest/api/3/issue/{issueIdOrKey}/transitions", scope: "write:jira-work" },
      ],
    },
    remove: { requires: "write", calls: [{ method: "DELETE", path: "/rest/api/3/issue/{issueIdOrKey}", scope: "write:jira-work" }] },
  },
};

/** Every sign-in reads the account it is (src/component/jira/signIn.ts), whatever was checked. */
const SIGN_IN_CALLS: ReadonlyArray<JiraCall> = [{ method: "GET", path: "/rest/api/3/myself", scope: "read:jira-user" }];

const isResourceType = (name: string): name is ResourceType => Object.hasOwn(FUNCTIONS, name);

/** The narrowest scopes covering the sign-in and each named permission of each named type, in `JIRA_SCOPES`' order. */
const scopesCovering = (needs: ReadonlyArray<{ readonly resourceType: ResourceType; readonly permission: Permission }>): ReadonlyArray<JiraScope> => {
  const calls = needs.flatMap(({ resourceType, permission }) =>
    Object.values(FUNCTIONS[resourceType])
      .filter(({ requires }) => requires === permission)
      .flatMap(({ calls }) => calls),
  );
  const wanted = new Set([...SIGN_IN_CALLS, ...calls].map(({ scope }) => scope));
  return JIRA_SCOPES.map(({ scope }) => scope).filter((scope) => wanted.has(scope));
};

const listed = (phrases: ReadonlyArray<string>): string =>
  phrases.length <= 2 ? phrases.join(" and ") : phrases.map((phrase, index) => (index === phrases.length - 1 ? `and ${phrase}` : phrase)).join(", ");

const warningFor = (scopes: ReadonlyArray<JiraScope>): string => {
  const can = JIRA_SCOPES.filter(({ scope }) => scopes.includes(scope)).map(({ canDo }) => canDo);
  const changes = scopes.some((scope) => scope === "write:jira-work" || scope === "manage:jira-project");
  return [
    `This Jira sign-in can ${listed(can)}, as far as the account's own Jira permissions allow.`,
    ...(changes ? ["Jive only reads Jira through it today: the connector refuses every change."] : []),
  ].join(" ");
};

const scopesFor = ({
  requested,
  permissions,
}: {
  readonly requested: ReadonlyArray<RequestedResource>;
  readonly permissions: ReadonlyArray<Permission>;
}): ReadonlyArray<JiraScope> =>
  scopesCovering(
    requested.flatMap(({ provider, resourceType }) => {
      if (provider !== PROVIDER || !isResourceType(resourceType)) throw new Error(`the Jira connector offers no ${provider} resource type "${resourceType}"`);
      return permissions.map((permission) => ({ resourceType, permission }));
    }),
  );

/** The credential for the permissions the Jira connector offers. Both resource types offer read. */
export const credentialFor = ({ requested }: { readonly requested: ReadonlyArray<RequestedResource> }): CredentialForRequested => {
  if (requested.length === 0) throw new Error("select a Jira resource before requesting a sign-in");
  if (new Set(requested.map(({ resourceType }) => resourceType)).size !== requested.length) {
    throw new Error("a Jira resource type was requested more than once");
  }
  const scopes = scopesFor({ requested, permissions: ["read"] });
  return { request: { scopes }, warning: warningFor(scopes) };
};

/** Scope analysis for the full provider contract. Jira sign-in continues to request only read. */
export const credentialForTaskBoardContract = ({ requested }: { readonly requested: ReadonlyArray<RequestedResource> }): CredentialForRequested => {
  const scopes = scopesFor({ requested, permissions: PERMISSIONS });
  return { request: { scopes }, warning: warningFor(scopes) };
};

/** Each function's permission and Jira calls, for the test that checks them against the task-board contract. */
export const functionCalls = FUNCTIONS;
