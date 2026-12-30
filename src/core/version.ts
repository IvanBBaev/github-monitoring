import { readFileSync } from "node:fs";

/** Read from package.json, which sits at a different depth in the bundle and in the test build. */
export function version(): string {
  for (let directory = new URL("./", import.meta.url); ; directory = new URL("../", directory)) {
    try {
      const manifest = JSON.parse(readFileSync(new URL("package.json", directory), "utf8")) as {
        name?: string;
        version: string;
      };
      if (manifest.name === "github-monitoring") return manifest.version;
    } catch {
      // No package.json here: look one level up.
    }
    if (directory.pathname === new URL("../", directory).pathname) return "unknown";
  }
}
