import { Option, Record as Rec } from "effect";
import { connectionOptionsOf, defineConnector } from "jive-abstract-connector";
import { taskBoard } from "jive-resource-provider-task-board";
import { jiraIdentity } from "../identity";
import { ATLASSIAN } from "./jira/http/impl";
import type { JiraToken } from "./jira/http/interface";
import { jiraSystem } from "./jira/system";

type TaskBoardTypes = (typeof taskBoard)["resourceTypes"];
type ReadOnly<Type> = Omit<Type, "permissions"> & { readonly permissions: readonly ["read"] };

const { board, task } = taskBoard.resourceTypes;

const readOnlyCapabilities = (capabilities: Readonly<Record<string, ReadonlyArray<string>>>): Readonly<Record<string, ReadonlyArray<string>>> =>
  Rec.filter(capabilities, (_, permission) => permission === "read");

/**
 * The task-board provider with `read` its only permission. `create`, `update` and `remove` still need `write`, which
 * `connection.allow` then has none of to give, so the gate refuses every write before the credential is opened.
 */
const readOnlyTaskBoard: Omit<typeof taskBoard, "resourceTypes"> & {
  readonly resourceTypes: { readonly board: ReadOnly<TaskBoardTypes["board"]>; readonly task: ReadOnly<TaskBoardTypes["task"]> };
} = {
  ...taskBoard,
  resourceTypes: {
    board: { ...board, permissions: ["read"] as const, permissionCapabilities: readOnlyCapabilities(board.permissionCapabilities) },
    task: { ...task, permissions: ["read"] as const, permissionCapabilities: readOnlyCapabilities(task.permissionCapabilities) },
  },
};

const setting = (name: "JIRA_API_URL" | "JIRA_AUTH_URL" | "REQUIRE_ACCOUNT_ACTIVATION"): Option.Option<string> => Option.fromUndefinedOr(process.env[name]);

/** Jira behind `defineConnector`'s check of the grant and the connection's reach, which every function here goes through. */
export const connector: ReturnType<typeof defineConnector<readonly [typeof readOnlyTaskBoard], JiraToken>> = defineConnector({
  providers: [readOnlyTaskBoard],
  connectionOptions: connectionOptionsOf(jiraIdentity.signIn),
  system: jiraSystem(() => ({
    api: Option.getOrElse(setting("JIRA_API_URL"), () => ATLASSIAN.api),
    auth: Option.getOrElse(setting("JIRA_AUTH_URL"), () => ATLASSIAN.auth),
  })),
  requireAccountActivation: () => Option.contains(setting("REQUIRE_ACCOUNT_ACTIVATION"), "true"),
});
