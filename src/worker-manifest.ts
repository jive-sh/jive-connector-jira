import { Array as Arr, Option } from "effect";
import { ATLASSIAN_PRODUCTION_ADDRESSES } from "./core/jira";
import { jiraIdentity } from "./identity";

/**
 * Declarative Cloudflare Dynamic Workers (`env.LOADER`) zero-binding manifest descriptor for `jive-connector-jira`
 * (`jive-abstract-connector#30`, `jive-abstract-connector#33`).
 *
 * Strictly zero `convex/*` imports and zero bindings: Jira Cloud 3LO routes every API request through Atlassian's
 * Cloud ID gateway (`https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3/...` and `/oauth/token/accessible-resources`)
 * and every OAuth exchange/refresh/revocation through `https://auth.atlassian.com/oauth/...` with `redirect: "manual"`.
 * Customer site URLs (`*.atlassian.net`) are only formatted into browser-facing resource URLs and account labels and
 * are never contacted over HTTP, so `allowDynamicConnectionHost` is strictly `false`.
 */

export const JIRA_WORKER_COMPATIBILITY_DATE = "2026-01-01";
export const MAX_WORKER_ALLOWED_HOSTS = 64;

const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_TLD_PATTERN = /^(?:[a-z]{2,}|xn--[a-z0-9-]{1,59}[a-z0-9])$/;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\p{Cc}]/u;
const MAX_HOSTNAME_LENGTH = 253;

/** Strict lowercase public DNS hostname check (no wildcards, IPs, localhost, internal/local domains, ports, or schemes). */
export const isPublicWorkerHostname = (value: string): boolean => {
  if (value.length === 0 || value.length > MAX_HOSTNAME_LENGTH) return false;
  if (value !== value.trim() || value !== value.toLowerCase()) return false;
  if (CONTROL_OR_WHITESPACE_PATTERN.test(value)) return false;
  if (value === "localhost" || value.endsWith(".localhost") || value.endsWith(".internal") || value.endsWith(".local")) return false;
  const labels = value.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!HOST_LABEL_PATTERN.test(label)) return false;
  }
  const maybeTld = Arr.last(labels);
  if (Option.isNone(maybeTld) || !HOST_TLD_PATTERN.test(maybeTld.value)) return false;
  if (!URL.canParse(`https://${value}`)) return false;
  const parsed = new URL(`https://${value}`);
  return parsed.hostname === value && parsed.host === value;
};

export const JIRA_API_HOST: string = new URL(ATLASSIAN_PRODUCTION_ADDRESSES.api).hostname;
export const JIRA_AUTH_HOST: string = new URL(ATLASSIAN_PRODUCTION_ADDRESSES.auth).hostname;
export const JIRA_ALLOWED_HOSTS: readonly [string, string] = [JIRA_API_HOST, JIRA_AUTH_HOST] as const;

export interface JiraWorkerManifest {
  readonly connector: "jira";
  readonly mainModule: "dist/worker.mjs";
  readonly compatibilityDate: string;
  readonly allowedHosts: readonly [string, string];
  readonly allowDynamicConnectionHost: false;
}

export const JIRA_WORKER_MANIFEST: JiraWorkerManifest = {
  connector: jiraIdentity.system,
  mainModule: "dist/worker.mjs",
  compatibilityDate: JIRA_WORKER_COMPATIBILITY_DATE,
  allowedHosts: JIRA_ALLOWED_HOSTS,
  allowDynamicConnectionHost: false,
} as const;

/** Whether `hostname` is permitted by Jira's declarative Dynamic Worker egress allowlist. */
export const isAllowedJiraHost = (hostname: string): boolean => isPublicWorkerHostname(hostname) && JIRA_WORKER_MANIFEST.allowedHosts.includes(hostname);
