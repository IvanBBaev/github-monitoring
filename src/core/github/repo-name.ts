/** A listed repository must be addressable by the same owner/name used by --repo. */
export function isRepoName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][\w-]*\/(?!\.{1,2}$)[\w.-]+$/i.test(value);
}
