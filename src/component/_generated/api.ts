/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as boards from "../boards.js";
import type * as connection from "../connection.js";
import type * as connector from "../connector.js";
import type * as credential from "../credential.js";
import type * as jira_answers from "../jira/answers.js";
import type * as jira_apiPath from "../jira/apiPath.js";
import type * as jira_boards from "../jira/boards.js";
import type * as jira_description from "../jira/description.js";
import type * as jira_failure from "../jira/failure.js";
import type * as jira_http_impl from "../jira/http/impl.js";
import type * as jira_http_interface from "../jira/http/interface.js";
import type * as jira_keys from "../jira/keys.js";
import type * as jira_oauthClient from "../jira/oauthClient.js";
import type * as jira_signIn from "../jira/signIn.js";
import type * as jira_system from "../jira/system.js";
import type * as jira_tasks from "../jira/tasks.js";
import type * as tasks from "../tasks.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { anyApi, componentsGeneric } from "convex/server";

const fullApi: ApiFromModules<{
  boards: typeof boards;
  connection: typeof connection;
  connector: typeof connector;
  credential: typeof credential;
  "jira/answers": typeof jira_answers;
  "jira/apiPath": typeof jira_apiPath;
  "jira/boards": typeof jira_boards;
  "jira/description": typeof jira_description;
  "jira/failure": typeof jira_failure;
  "jira/http/impl": typeof jira_http_impl;
  "jira/http/interface": typeof jira_http_interface;
  "jira/keys": typeof jira_keys;
  "jira/oauthClient": typeof jira_oauthClient;
  "jira/signIn": typeof jira_signIn;
  "jira/system": typeof jira_system;
  "jira/tasks": typeof jira_tasks;
  tasks: typeof tasks;
}> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
> = anyApi as any;

export const components = componentsGeneric() as unknown as {};
