import { Effect, Layer, pipe } from "effect";
import { jiraIdentity } from "../../identity";
import { credentialFor, READ_ONLY_RESOURCES, type RequestedResource } from "../credential";
import { ofConnection, type JiraFailure } from "./failure";
import * as boards from "./boards";
import { jiraHttpLayer, type AtlassianAddresses } from "./http/impl";
import type { JiraHttp, JiraToken } from "./http/interface";
import * as signIn from "./signIn";
import * as tasks from "./tasks";

/** What every write answers, whatever it asks for: Jira isn't asked anything, so nothing in it can change. */
const READ_ONLY = { status: "refused" as const, reason: "the Jira connector is read only" };
const readOnly = () => Effect.succeed(READ_ONLY);

const NO_CREDENTIAL = { status: "refused" as const, reason: "the Jira connector gives no job a credential; a job reads boards and tasks through it" };

/**
 * Jira as a connector's system: what `defineConnector` runs, each function after organization ownership, enabled
 * resource types, and reach were checked. The token is only ever in memory, and no function answers with it.
 */
export const jiraSystem = (addresses: () => AtlassianAddresses) => {
  const run = <A>(step: () => Effect.fn.Return<A, JiraFailure, JiraHttp>): Effect.Effect<A, JiraFailure> =>
    pipe(Effect.gen(step), Effect.provide(Layer.suspend(() => jiraHttpLayer(addresses()))));
  return {
    system: jiraIdentity.system,
    legacyResources: READ_ONLY_RESOURCES,
    setupSteps: [],
    credentialFor: (input: { readonly requested: ReadonlyArray<RequestedResource> }) => {
      const { request, warning } = credentialFor(input);
      return { request: { scopes: [...request.scopes], parameters: {} }, warning };
    },
    refusals: {
      otherPermissions: "Atlassian gave other permissions than the read scopes; the sign-in was ended",
      noRefreshToken: "Atlassian gave no refresh token; connect Jira again",
      insecureAddress: "Atlassian's address isn't HTTPS, so nothing was sent",
    },
    exchange: (input: { readonly blob: string; readonly requested: ReadonlyArray<RequestedResource> }) => run(() => signIn.exchange(input)),
    refresh: (input: { readonly blob: string }) => ofConnection(run(() => signIn.refresh(input))),
    end: (input: { readonly token: JiraToken }) => run(() => signIn.end(input.token)),
    tokenOf: (blob: string): JiraToken => signIn.tokenOf(blob),
    secretsOf: (token: JiraToken): ReadonlyArray<string> => signIn.secretsOf(token),
    issue: () => Effect.succeed(NO_CREDENTIAL),
    resources: {
      board: {
        create: readOnly,
        get: (input: Parameters<typeof boards.get>[0]) => ofConnection(run(() => boards.get(input))),
        list: (input: Parameters<typeof boards.list>[0]) => ofConnection(run(() => boards.list(input))),
        update: readOnly,
        remove: readOnly,
        resolve: (input: Parameters<typeof boards.resolve>[0]) => ofConnection(run(() => boards.resolve(input))),
      },
      task: {
        create: readOnly,
        get: (input: Parameters<typeof tasks.get>[0]) => ofConnection(run(() => tasks.get(input))),
        list: (input: Parameters<typeof tasks.list>[0]) => ofConnection(run(() => tasks.list(input))),
        update: readOnly,
        remove: readOnly,
        resolve: (input: Parameters<typeof tasks.resolve>[0]) => ofConnection(run(() => tasks.resolve(input))),
      },
    },
  };
};
