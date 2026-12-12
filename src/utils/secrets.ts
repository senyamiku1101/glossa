import { config } from "../../package.json";

/**
 * API keys live in the login manager (logins.json, encrypted with the
 * profile's key4.db and, if set, the primary password), not in prefs.js,
 * which is plain text and ends up in profile backups and bug reports.
 */
const ORIGIN = `chrome://${config.addonRef}`;
const REALM = config.addonName;

/** Keys of the active settings; they existed as prefs in v0.1. */
export const SECRET_NAMES = [
  "api.key",
  "embed.key",
  "markdown.cloud.token",
  "markdown.mineru.token",
] as const;
/** Saved profiles keep their own copies as `profile:<id>:api|embed`. */
export type SecretName =
  (typeof SECRET_NAMES)[number] | `profile:${string}:${"api" | "embed"}`;

type LoginManager = typeof Services.logins & {
  addLogin?: (login: nsILoginInfo) => void;
};

function findLogin(name: SecretName) {
  // A null form action origin selects HTTP-realm style logins.
  return Services.logins
    .findLogins(ORIGIN, null as unknown as string, REALM)
    .find((login) => login.username === name);
}

export function getSecret(name: SecretName): string {
  try {
    return findLogin(name)?.password || "";
  } catch (error) {
    // e.g. the user cancelled the primary-password prompt
    ztoolkit.log(`[Glossa] cannot read ${name}`, error);
    return "";
  }
}

/**
 * Strict credential read used during profile save/switch operations: throws if
 * the login store is locked or inaccessible so callers abort instead of
 * mistaking a read failure for an intentionally empty key.
 */
export function getSecretStrict(name: SecretName): string {
  return findLogin(name)?.password || "";
}

export async function setSecret(name: SecretName, value: string) {
  const logins = Services.logins as LoginManager;
  const existing = findLogin(name);
  // Only an explicit clear should remove a login. A replacement must not lose
  // the original if the login manager cannot save the new value.
  if (!value) {
    if (existing) logins.removeLogin(existing);
    return;
  }
  if (existing?.password === value) return;
  const LoginInfo = Components.Constructor(
    "@mozilla.org/login-manager/loginInfo;1",
    "nsILoginInfo",
    "init",
  );
  const login = new LoginInfo(ORIGIN, null, REALM, name, value, "", "");
  if (existing) {
    logins.modifyLogin(existing, login);
  } else if (typeof logins.addLoginAsync === "function") {
    await logins.addLoginAsync(login);
  } else if (typeof logins.addLogin === "function") {
    logins.addLogin(login);
  } else {
    throw new Error("Login manager cannot store credentials");
  }
}

/**
 * Atomically update a pair of secrets (e.g. chat + embedding keys). Reads
 * previous values strictly first; if the second write fails, rolls the first
 * secret back to its previous value before rethrowing.
 */
export async function setSecretPair(
  first: readonly [SecretName, string],
  second: readonly [SecretName, string],
): Promise<void> {
  const prevFirst = getSecretStrict(first[0]);
  getSecretStrict(second[0]);
  await setSecret(first[0], first[1]);
  try {
    await setSecret(second[0], second[1]);
  } catch (error) {
    try {
      await setSecret(first[0], prevFirst);
    } catch (rollbackError) {
      ztoolkit.log(
        `[Glossa] failed to roll back ${first[0]} after ${second[0]} write error`,
        rollbackError,
      );
    }
    throw error;
  }
}

/** Glossa 0.1 kept keys in prefs.js. Move them over once, then clear them. */
export async function migrateLegacySecrets() {
  await Services.logins.initializationPromise;
  for (const name of SECRET_NAMES) {
    const pref = `${config.prefsPrefix}.${name}`;
    const legacy = Zotero.Prefs.get(pref, true);
    if (legacy === undefined) continue;
    try {
      // A locked login store is not an empty one. Let lookup errors preserve
      // the legacy preference instead of overwriting a newer saved login.
      if (typeof legacy === "string" && legacy && !findLogin(name)) {
        await setSecret(name, legacy);
      }
      Zotero.Prefs.clear(pref, true);
    } catch (error) {
      // Keep the pref so the key is not lost; retry on next startup.
      ztoolkit.log(`[Glossa] could not migrate ${name}`, error);
    }
  }
}
