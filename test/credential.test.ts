import { describe, expect, test } from "bun:test";
import { taskBoard } from "jive-resource-provider-task-board";
import { jiraIdentity } from "../src/client";
import { credentialFor, credentialForTaskBoardContract, functionCalls, READ_ONLY_RESOURCES } from "../src/component/credential";
import { SCOPES } from "../src/oauth-app";

const board = { provider: "task-board", resourceType: "board" } as const;
const task = { provider: "task-board", resourceType: "task" } as const;

const CHANGES = "Jive only reads Jira through it today: the connector refuses every change.";

describe("full task-board scope analysis", () => {
  test.each([
    {
      name: "boards",
      requested: [board],
      scopes: ["read:jira-work", "read:jira-user", "manage:jira-project"],
      warning: `This Jira sign-in can read every project and issue the account can see, read the names and email addresses of the site's people, and change project settings and archive projects, as far as the account's own Jira permissions allow. ${CHANGES}`,
    },
    {
      name: "tasks",
      requested: [task],
      scopes: ["read:jira-work", "read:jira-user", "write:jira-work"],
      warning: `This Jira sign-in can read every project and issue the account can see, read the names and email addresses of the site's people, and create, change and delete issues and comment on them as that person, as far as the account's own Jira permissions allow. ${CHANGES}`,
    },
    {
      name: "boards and tasks",
      requested: [board, task],
      scopes: ["read:jira-work", "read:jira-user", "write:jira-work", "manage:jira-project"],
      warning: `This Jira sign-in can read every project and issue the account can see, read the names and email addresses of the site's people, create, change and delete issues and comment on them as that person, and change project settings and archive projects, as far as the account's own Jira permissions allow. ${CHANGES}`,
    },
  ] as const)("asks for $name with the narrowest scopes and says what they can do", ({ requested, scopes, warning }) => {
    expect(credentialForTaskBoardContract({ requested })).toEqual({ request: { scopes }, warning });
  });

  test("answers the same whatever the order, and a type named twice once", () => {
    expect(credentialForTaskBoardContract({ requested: [task, board, task] })).toEqual(credentialForTaskBoardContract({ requested: [board, task] }));
  });

  test("never asks for offline_access, which the sign-in adds, or site administration", () => {
    const { request } = credentialForTaskBoardContract({ requested: [board, task] });
    expect(request.scopes).not.toContain("offline_access");
    expect(request.scopes).not.toContain("manage:jira-configuration");
  });

  test.each([
    { name: "a type it doesn't offer", requested: { provider: "task-board", resourceType: "comment" } },
    { name: "another provider's type", requested: { provider: "git-host", resourceType: "board" } },
  ])("throws for $name, which the abstract never passes", ({ requested }) => {
    expect(() => credentialForTaskBoardContract({ requested: [requested] })).toThrow("the Jira connector offers no");
  });
});

describe("each function's Jira calls", () => {
  test.each([{ resourceType: "board" }, { resourceType: "task" }] as const)(
    "need the permission the task-board contract gives for the $resourceType's",
    ({ resourceType }) => {
      const requires = Object.fromEntries(Object.entries(functionCalls[resourceType]).map(([name, { requires }]) => [name, requires]));
      expect(requires).toEqual({ ...taskBoard.resourceTypes[resourceType].requires });
    },
  );

  test("cover both permissions the contract declares for each type", () => {
    expect([...taskBoard.resourceTypes.board.permissions]).toEqual(["read", "write"]);
    expect([...taskBoard.resourceTypes.task.permissions]).toEqual(["read", "write"]);
  });
});

describe("today's sign-in", () => {
  test("reaches the whole account, and no passkey signs for its site", () => {
    expect(jiraIdentity).toEqual({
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
    });
  });

  test("requires a nonempty selection of distinct offered resources", () => {
    for (const requested of [[], [task, task], [{ ...board, provider: "other" }], [{ ...board, resourceType: "comment" }]]) {
      expect(() => credentialFor({ requested })).toThrow();
    }
  });

  test("asks for and accepts the read scopes, which are reading boards and tasks", () => {
    expect(SCOPES).toEqual(["read:jira-work", "read:jira-user"]);
    for (const requested of [[board], [task], READ_ONLY_RESOURCES]) {
      expect(SCOPES).toEqual(credentialFor({ requested }).request.scopes);
    }
  });
});
