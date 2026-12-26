# jive-connector-jira

Lets an organization's workflows and pipelines read Jira Cloud through [Jive](https://jive.sh) without ever holding a
Jira credential, and without any way to change Jira. It is a
[Convex component](https://docs.convex.dev/components): the component keeps one person's Atlassian sign-in sealed, and
every use of it is one function call, checked against a grant before Jira is asked anything.

A workflow declares a named `task` or `board` with `read` permission. For example, its Jive organization can bind
the name `issue` to the task `abc/abc-12` on its own Jira connector. The workflow never receives a Jira token.

An organization can also call the component directly for a verified member. Here the member's account needs
its own `read` grant on the task.

```ts
const task = await ctx.runAction(components.taskBoardJira.tasks.get, {
  connection,
  caller: { holder: "account:1234", organization: "acme" },
  id: "abc/abc-12",
});
// { status: "found", resource: { id: "abc/abc-12", key: "ABC-12", board: "abc", title, description, status, assignee, url, updatedAt } }
// { status: "missing" }
// { status: "refused", reason: "account:1234 has no grant of \"read\" on the task \"abc/abc-12\"" }
```

It implements the task-board provider of
[jive-resource-provider-task-board](https://github.com/jive-sh/jive-resource-provider-task-board), where the
functions' arguments and answers are declared. What checks grants and seals the sign-in is
[jive-abstract-connector](https://github.com/jive-sh/jive-abstract-connector).

## Install it

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import { v } from "convex/values";
import taskBoardJira from "jive-connector-jira/convex.config.js";

const app = defineApp({ env: { CONNECTION_KEY: v.optional(v.string()) } });
app.use(taskBoardJira, { env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });
export default app;
```

`CONNECTION_KEY` is `<version>:<base64 of 32 random bytes>`. Without a usable one nothing connects.

The component's name is `taskBoardJira`, the name it had before the package was renamed, so an app mounts it there and
its tables keep the connections already in them. The mount holds `accountAdmission`, `connections`, `connectionUses`, and `grants` from
[`connectionTables`](https://github.com/jive-sh/jive-abstract-connector). Nothing read from Jira is stored.

An app can set the component environment variable `REQUIRE_ACCOUNT_ACTIVATION` to `"true"` to stage a migration
from one account per organization. A same-account reconnect keeps its connection ID. Before enabling additional
accounts with `connection.activateAdditionalAccounts`, pin existing bindings to their connection IDs. Use
`connection.forOrganization` to list connections and pass a selected connection ID to resource calls.

## What it reads

A **board** is a Jira project and a **task** is an issue. A board's id is the project's key, and a task's is
`<board>/<issue key>`, both lowercase: `abc`, `abc/abc-12`.

| | What it does at Jira | Permission |
| --- | --- | --- |
| `boards.get` | Reads one project's key and name | `read` on it |
| `boards.list` | Reads every project the account can see | `read` on every board |
| `tasks.get` | Reads one issue's summary, description, status, assignee and last update | `read` on it |
| `tasks.list` | Reads those of every issue of one board | `read` on every task |
| `create`, `update`, `remove` of both | Nothing: answers `refused` | none can be granted |
| `connection.issue` | Nothing: answers `refused`. No job gets a Jira credential | |

- **A description is its text.** Jira keeps it as a formatted document; the component answers with what a person reads.
- **A listing is whole or refused.** More than 8,000 items, or 12 MiB of tasks, is refused, and so is a listing Jira cut
  short. A board the account can't see is refused too: Jira itself answers a search of it with no issues.
- **A listing has 30 seconds.** A board too long to read in that time is refused.
- **A grant may pin Jira's own id** of the issue or project (`immutableId`). Any matching pinned grant can authorize it;
  whatever else later has the key is missing, unless another matching grant has no pin.
- **A moved issue and a renamed project are missing under their old keys,** although Jira would answer with the new one:
  the requested key must match the project or issue Jira returns.

## Read only

Each of these alone keeps Jira unchanged:

1. **The sign-in** asks Atlassian for `read:jira-work` and `read:jira-user`, the scopes `credentialFor` gives for
   reading boards and tasks. A sign-in that comes back with any other permission, at the start or at a renewal, is
   ended instead of kept.
2. **The grants.** `read` is the only permission the connector has, so `connection.allow` can't give `write`, which every
   write needs.
3. **The code.** Every write answers `the Jira connector is read only` without asking Jira.
4. **The HTTP client** can send Jira nothing but a `GET`. Its two `POST`s go to Atlassian's sign-in: one for a token, one
   to end one.

Nothing read from Jira is stored, and an error never repeats what Jira wrote.

## Connecting an account

`src/connect` runs in the Jive extension. It opens Atlassian's consent page, where the person picks a site and accepts.
It brings back Atlassian's one-time code and never a token: the component exchanges the code, so the token first exists
sealed inside the component. The code is useless without the PKCE verifier sent with it.

The extension sign-in uses the app of
[Atlassian's own VS Code extension](https://github.com/atlassian/atlascode/blob/main/src/atlclients/strategyData.ts),
a public client with no secret. So **Atlassian's page names that extension, not Jive**, and:

- The site's administrators see that extension among the connected apps, not Jive. Connect with it only a site whose
  owner knows it is Jive reading, and allows it.
- Atlassian says [a new grant's permissions replace the earlier one's](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/),
  so a person who uses the VS Code extension may have to sign in to it again, and when they do, the connection refuses to
  renew and has to be connected again.
- A connection is for one Jira site. A sign-in that reaches several is ended: the consent page doesn't say which was meant.

An installing server can use its own registered app instead. Supply `JIRA_OAUTH_CLIENT_ID`,
`JIRA_OAUTH_CLIENT_SECRET`, and `JIRA_OAUTH_REDIRECT_URI` to the component. The redirect URI must match the
server's registered HTTPS OAuth callback. Both clients request the same read scopes.

The access token lasts about an hour. The component renews it with a refresh token that works once and ends after 90 days
without use.

## Account status

`connection.forOrganization` answers each account's `status`: `Connected` or `SignInExpired`. A sign-in expires when Jira answers a call with HTTP 401, or Atlassian refuses a renewal because the refresh token is no longer valid ([Atlassian's refresh tokens](https://developer.atlassian.com/cloud/oauth/getting-started/refresh-tokens/)). The person signs in again to clear it. A 401 that says the scope doesn't match, a missing permission (403 or 404), a rate limit (429), an outage or a timeout changes nothing. The status changes when a call finds out: nothing asks Atlassian on a schedule.

## Signing in for chosen resources

A connector page starts each new sign-in with both resources unchecked. Checking `board` or `task` requests
the connector's `read` permission for that resource type. `credentialFor` gives the Atlassian OAuth 2.0 (3LO)
scopes and warning. Both types use the same scopes because Atlassian's classic read scope covers projects and issues.

```ts
import { credentialFor } from "jive-connector-jira";

const { request, warning } = credentialFor({ requested: [{ provider: "task-board", resourceType: "task" }] });
// request.scopes: ["read:jira-work", "read:jira-user"]
```

| Checked | Scopes | Warning |
| --- | --- | --- |
| `board`, `task`, or both | `read:jira-work`, `read:jira-user` | This Jira sign-in can read every project and issue the account can see and read the names and email addresses of the site's people, as far as the account's own Jira permissions allow. |

`connection.request({ requested })` previews the scopes and warning. When replacing a sign-in, include its connection
ID and organization in `replacing`; the component appends the name of each resource the replacement drops.
Pass the selection to `connection.connect` after consent. The exchange checks that Atlassian returned exactly the
planned scopes and the connection serves only the checked types, subject to its grants.

`read:jira-work` covers reading projects and issues. The sign-in also reads `GET /rest/api/3/myself` with
`read:jira-user`. The OAuth driver adds `offline_access` for refresh. The component checks the same read scopes on
renewal. See [Atlassian's classic scopes](https://developer.atlassian.com/cloud/jira/platform/scopes-for-oauth-2-3LO-and-forge-apps/).

The full task-board provider also declares `write`. Adding writes would need `manage:jira-project` to rename or
archive projects and `write:jira-work` to create, edit, transition or delete issues. Permanently deleting a project
would require `manage:jira-configuration`. The provider's board creation spec holds a name, so the gate has no
project key to authorize. The Jira connector refuses writes in this release. See the
[project](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-projects/) and
[issue](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/) endpoint references.

## Open questions

The repository tests use a fake Jira. The following questions need evidence from the real OAuth app.

- What the consent page shows, and whether Atlassian accepts that app's read scopes without its write ones. Its token
  endpoint does accept the app without a secret.
- Whether ending one refresh token also ends the person's sign-in to the VS Code extension, or, when an account is
  connected again, the sign-in just made. Atlassian lists the revocation endpoint and doesn't document what it ends.
- The access token of an ended sign-in may work until its hour is over.
- A renewal cut off after Atlassian answered it and before the component stored it leaves a refresh token that was already
  used. The connection then has to be connected again.

## Work on it

- `bun run codegen` regenerates `src/component/_generated` against a local Convex backend. Commit the result.
- `bun run jive:cicd:build` builds the package and checks it implements the contract; `bun run jive:cicd:audit` type-checks, tests, lints
  and format-checks the package with [the settings every Jive package shares](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings),
  which ban `null` and `undefined`: what may be absent is an `Option`. It also pushes
  `example/convex` to a local backend and runs the tests, which use a fake Jira and no account.
- A push to `main` publishes the version in `package.json`.

## Moving from jive-connector-task-board-jira

Replace `jive-connector-task-board-jira` 0.2.1 with `jive-connector-jira` 0.1.2. Keep the `taskBoardJira` mount
and its `CONNECTION_KEY` to retain its tables and sealed connections. The connector reads pre-redesign connections
as having both read types enabled.

1. **The dependency** in `package.json`: `"jive-connector-task-board-jira": "0.2.1"` becomes
   `"jive-connector-jira": "0.1.2"`.
2. **The imports**: `jive-connector-task-board-jira/convex.config.js` becomes `jive-connector-jira/convex.config.js`
   in `convex.config.ts`, and `jiraIdentity` and `jiraOAuth` are imported from `jive-connector-jira`.
3. **The sign-in call.** Carry the selected types to the OAuth callback and pass them as `requested` to
   `connection.connect`. The legacy extension path can pass both types to retain its fixed read behavior. For the
   connector page, pass the existing connection ID and organization in the replacement preview.
4. **The mount.** Keep the `taskBoardJira` key in `installConnectors`' `components` and the `installed.ts` entry.
   On `@jive-sh/server`, keep `app.use(taskBoardJira, { name: "taskBoardJira", ... })` and the component environment
   mapping. Update the test imports that load the package directly. Regenerate the installing app's component API
   and update its lockfile.

In `jive-sh-organization`, update the npm trusted-publishing target in `src/convex/npmTrustTargets.json` to the new
package and repository names and retain its repository ID.
