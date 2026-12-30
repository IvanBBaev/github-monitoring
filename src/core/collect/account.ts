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
  const user = await client.get<ApiUser>("/user");
  const id = store.getMeta("account_id");
  const host = store.getMeta("account_host");
  if (id !== undefined && (id !== String(user.id) || host !== client.host)) {
    throw new Error(
      `this store belongs to ${store.getMeta("account_login")} on ${host}, but the token is for ` +
        `${user.login} on ${client.host}. Use another store file (--db) for this account.`,
    );
  }
  store.transaction(() => {
    checkActive();
    store.setMeta("account_id", String(user.id));
    store.setMeta("account_login", user.login);
    store.setMeta("account_host", client.host);
  });
}
