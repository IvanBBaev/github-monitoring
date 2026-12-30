import { execFileSync } from "node:child_process";

export type Env = Record<string, string | undefined>;

/** GH_TOKEN, then GITHUB_TOKEN, then the GitHub CLI. */
export function findToken(env: Env, apiUrl?: string): string | undefined {
  const fromEnv = env["GH_TOKEN"] || env["GITHUB_TOKEN"];
  if (fromEnv) return fromEnv;
  // Ask gh for the token of exactly the server we talk to, never for its default one.
  const host = apiUrl ? new URL(apiUrl).hostname.replace(/^api\./, "") : "github.com";
  try {
    const token = execFileSync("gh", ["auth", "token", "--hostname", host], {
      encoding: "utf8",
      env: env,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}
