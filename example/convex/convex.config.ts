import { defineApp } from "convex/server";
import { v } from "convex/values";
import taskBoardJira from "jive-connector-jira/convex.config.js";

const app = defineApp({
  env: { CONNECTION_KEY: v.optional(v.string()), JIRA_API_URL: v.optional(v.string()), JIRA_AUTH_URL: v.optional(v.string()) },
});
app.use(taskBoardJira, {
  env: { CONNECTION_KEY: app.env.CONNECTION_KEY, JIRA_API_URL: app.env.JIRA_API_URL, JIRA_AUTH_URL: app.env.JIRA_AUTH_URL },
});

export default app;
