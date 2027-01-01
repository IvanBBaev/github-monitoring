import type { GitHubClient } from "../github/client.js";
import type { ApiUser } from "../github/types.js";
import type { Store } from "../store/store.js";

/**
 * One store belongs to one account: another account sees other repositories and permissions, and
 * would mark the first one's repositories as gone. The numeric id decides, so a renamed login passes.
 */
export async function checkAccount(
  client: GitHubClient,
  store: Store,
  checkActive: () => void,
): Promise<void> {
  const user = await client.get<ApiUser | null | undefined>("/user");
  // Never bind a new store to a coerced ID or refresh an existing listing on an incomplete identity.
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) {
    throw new Error("Invalid account ID. Retry collection.");
  }
  const login = user.login;
  if (typeof login !== "string" || !login || [...login].some((ch) => ch <= " " || ch === "\x7f")) {
    throw new Error("Invalid account login. Retry collection.");
  }
  const id = store.getMeta("account_id");
  const host = store.getMeta("account_host");
  if (id !== undefined && (id !== String(user.id) || host !== client.host)) {
    throw new Error(
      `this store belongs to ${store.getMeta("account_login")} on ${host}, but the token is for ` +
        `${login} on ${client.host}. Use another store file (--db) for this account.`,
    );
  }
  store.transaction(() => {
    checkActive();
    store.setMeta("account_id", String(user.id));
    store.setMeta("account_login", login);
    store.setMeta("account_host", client.host);
  });
}
