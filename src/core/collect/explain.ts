import { GitHubError, RateLimitError } from "../github/client.js";

/** The fine-grained token permission each area needs. */
const PERMISSIONS: Record<string, string> = {
  account: "a valid token",
  repos: '"Metadata: read"',
  traffic: '"Administration: read"',
  runs: '"Actions: read"',
  workflows: '"Actions: read"',
};

/** Turns a failure into a sentence that says what to do about it. */
export function explain(error: unknown, area: string): string {
  if (error instanceof RateLimitError) {
    const reset = error.resetAt ? `; it resets at ${error.resetAt.toISOString()}` : "";
    return `the rate limit ran out${reset}`;
  }
  if (error instanceof GitHubError) {
    const said = `${error.status} ${error.detail}`;
    if (error.status === 401) return `the token is invalid or expired (${said})`;
    if (error.ssoUrl) return `the organisation requires SSO; authorise the token at ${error.ssoUrl}`;
    if (error.status === 403 && /not accessible by/i.test(error.detail)) {
      return `the token lacks a permission, probably ${PERMISSIONS[area] ?? area} (${said})`;
    }
    if (error.status === 403 && /push access/i.test(error.detail)) {
      return `needs write access to the repository (${said})`;
    }
    if (error.status === 404) {
      return `not found: the feature is off, or the token lacks ${PERMISSIONS[area] ?? area} (${said})`;
    }
    return said;
  }
  if (error instanceof Error) {
    // fetch() hides the useful part ("ENOTFOUND api.github.com") in the cause.
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
    return error.message + cause;
  }
  return String(error);
}
