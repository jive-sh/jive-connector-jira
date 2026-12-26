import type { JiraToken } from "./http/interface";

/** A path of one site's Jira REST API, version 3. */
export const jiraPath = (cloudId: JiraToken["cloudId"], ...path: ReadonlyArray<string>): ReadonlyArray<string> => [
  "ex",
  "jira",
  cloudId,
  "rest",
  "api",
  "3",
  ...path,
];
