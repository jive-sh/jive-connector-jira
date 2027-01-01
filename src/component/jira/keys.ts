import { Array as Arr, Option, Record as Rec, pipe } from "effect";

/**
 * Jira's own rules for its keys, checked before one reaches an address or a query. The gate parses an id into its parts;
 * a part is written as the caller wrote it, and Jira's keys are uppercase.
 */

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,99}$/;
const ISSUE_KEY = /^([A-Z][A-Z0-9_]{1,99})-[1-9][0-9]{0,17}$/;
const NUMERIC_ID = /^[0-9]+$/;

export type Parts = Readonly<Record<string, string>>;

export const projectKeyOf = (board: string): Option.Option<string> => Option.filter(Option.some(board.toUpperCase()), (key) => PROJECT_KEY.test(key));

export const numericIdOf = (value: string): Option.Option<string> => Option.filter(Option.some(value), (id) => NUMERIC_ID.test(id));

export interface TaskKey {
  readonly project: string;
  readonly issue: string;
}

/**
 * The issue a task id names. The connection's reach is decided by the id's board, so an issue of another
 * project under that board is no task.
 */
export const taskKeyOf = (parts: Parts): Option.Option<TaskKey> =>
  pipe(
    Option.all({ board: Rec.get(parts, "board"), key: Rec.get(parts, "key") }),
    Option.map(({ board, key }) => ({ project: board.toUpperCase(), issue: key.toUpperCase() })),
    Option.filter(({ project, issue }) => Option.contains(Option.flatMap(Option.fromNullOr(ISSUE_KEY.exec(issue)), Arr.get(1)), project)),
  );

/** The project and issue key of an issue key Jira returned (e.g. `"ABC-1"` -> `{ project: "ABC", issue: "ABC-1" }`). */
export const taskKeyFromIssueKey = (issueKey: string): Option.Option<TaskKey> => {
  const issue = issueKey.toUpperCase();
  return Option.map(Option.flatMap(Option.fromNullOr(ISSUE_KEY.exec(issue)), Arr.get(1)), (project) => ({ project, issue }));
};

export const boardId = (projectKey: string): string => projectKey.toLowerCase();
export const taskId = ({ project, issue }: TaskKey): string => `${project}/${issue}`.toLowerCase();
