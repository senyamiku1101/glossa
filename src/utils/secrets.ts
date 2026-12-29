import { config } from "../../package.json";

/**
 * API keys live in the login manager (logins.json, encrypted with the
 * profile's key4.db and, if set, the primary password), not in prefs.js,
 * which is plain text and ends up in profile backups and bug reports.
 *
 * Firefox 153 / Zotero 11 deprecated/removed synchronous `nsILoginManager`
 * methods (`findLogins`, `modifyLogin`, `removeLogin`, `addLogin`) in favor of
 * their async equivalents (`getAllLogins`, `searchLoginsAsync`,
 * `modifyLoginAsync`, `removeLoginAsync`, `addLoginAsync`), and `findLogins`
 * may still exist on the XPCOM interface while throwing or returning empty.
 * We read via `getAllLogins()` first, keep an authoritative in-memory cache
 * hydrated on startup / settings load, and store new/updated credentials under
 * a standard `https://` origin while seamlessly reading and upgrading legacy
 * `chrome://glossa` entries across Zotero 7–11.
 */
const LEGACY_ORIGIN = `chrome://${config.addonRef}`;
const HTTPS_ORIGIN = "https://glossa.openzotero.org";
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

type LoginManager = Partial<typeof Services.logins> & {
  initializationPromise?: Promise<unknown>;
  addLogin?: (login: nsILoginInfo) => void;
  addLoginAsync?: (login: nsILoginInfo) => Promise<nsILoginInfo>;
  modifyLogin?: (oldLogin: nsILoginInfo, newLogin: nsILoginInfo) => void;
  modifyLoginAsync?: (
    oldLogin: nsILoginInfo,
    newLogin: nsILoginInfo,
  ) => Promise<nsILoginInfo>;
  removeLogin?: (login: nsILoginInfo) => void;
  removeLoginAsync?: (login: nsILoginInfo) => Promise<void>;
  findLogins?: (
    origin: string,
    actionOrigin: string,
    httpRealm: string,
  ) => nsILoginInfo[];
  searchLoginsAsync?: (matchData: {
    origin?: string;
    formActionOrigin?: string | null;
    httpRealm?: string;
  }) => Promise<nsILoginInfo[]>;
  getAllLogins?: () => Promise<nsILoginInfo[]>;
};

const secretCache = new Map<SecretName, string>();
let cacheHydrated = false;
let secretQueue: Promise<void> = Promise.resolve();

function runSecretMutation<T>(fn: () => Promise<T>): Promise<T> {
  const next = secretQueue.then(fn, fn);
  secretQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function isGlossaOrigin(origin: string): boolean {
  return origin === HTTPS_ORIGIN || origin === LEGACY_ORIGIN;
}

function loginOriginOf(login: nsILoginInfo | undefined): string {
  return String((login as any)?.origin ?? (login as any)?.hostname ?? "");
}

function matchesGlossaLogin(login: nsILoginInfo | undefined): boolean {
  if (!login || !login.username) return false;
  const loginOrigin = loginOriginOf(login);
  if (loginOrigin && !isGlossaOrigin(loginOrigin)) return false;
  if (login.httpRealm && login.httpRealm !== REALM) return false;
  return true;
}

function pickPreferredLogin(
  list: readonly nsILoginInfo[],
  name: SecretName,
): nsILoginInfo | undefined {
  let fallback: nsILoginInfo | undefined;
  for (const login of list) {
    if (login?.username !== name) continue;
    if (loginOriginOf(login) === HTTPS_ORIGIN) return login;
    fallback ??= login;
  }
  return fallback;
}

function isAuthOrLockError(error: unknown): boolean {
  const msg = String((error as any)?.message || error || "");
  return /cancel|abort|lock|password|denied/i.test(msg);
}

function hasAsyncLoginRead(logins: LoginManager | undefined): boolean {
  return (
    typeof logins?.getAllLogins === "function" ||
    typeof logins?.searchLoginsAsync === "function"
  );
}

function hydrateCacheFromList(list: readonly nsILoginInfo[]): void {
  secretCache.clear();
  for (const login of list) {
    if (
      login?.username &&
      typeof login.password === "string" &&
      login.password &&
      loginOriginOf(login) !== HTTPS_ORIGIN
    ) {
      secretCache.set(login.username as SecretName, login.password);
    }
  }
  for (const login of list) {
    if (
      login?.username &&
      typeof login.password === "string" &&
      login.password &&
      loginOriginOf(login) === HTTPS_ORIGIN
    ) {
      secretCache.set(login.username as SecretName, login.password);
    }
  }
  cacheHydrated = true;
}

function dedupeLogins(
  groups: readonly (readonly nsILoginInfo[] | undefined)[],
): nsILoginInfo[] {
  const seen = new Set<string>();
  const out: nsILoginInfo[] = [];
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const login of group) {
      if (!login || !login.username) continue;
      const key = `${loginOriginOf(login)}\0${login.httpRealm || ""}\0${login.username}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(login);
    }
  }
  return out;
}

function findLoginSync(name: SecretName): nsILoginInfo | undefined {
  const logins = Services.logins as LoginManager;
  if (typeof logins.findLogins !== "function") return undefined;
  // A null form action origin selects HTTP-realm style logins.
  const combined = dedupeLogins([
    logins.findLogins(HTTPS_ORIGIN, null as unknown as string, REALM),
    logins.findLogins(LEGACY_ORIGIN, null as unknown as string, REALM),
  ]).filter(matchesGlossaLogin);
  return pickPreferredLogin(combined, name);
}

async function queryGlossaLoginsAsync(): Promise<nsILoginInfo[]> {
  const logins = Services.logins as LoginManager;
  if (logins.initializationPromise) {
    await logins.initializationPromise;
  }
  let raw: nsILoginInfo[];
  if (typeof logins.getAllLogins === "function") {
    raw = await logins.getAllLogins();
  } else if (typeof logins.searchLoginsAsync === "function") {
    const httpsMatches = await logins.searchLoginsAsync({
      origin: HTTPS_ORIGIN,
      httpRealm: REALM,
    });
    let legacyMatches: nsILoginInfo[] = [];
    try {
      legacyMatches = await logins.searchLoginsAsync({
        origin: LEGACY_ORIGIN,
        httpRealm: REALM,
      });
    } catch (error) {
      if (isAuthOrLockError(error)) throw error;
    }
    raw = dedupeLogins([httpsMatches, legacyMatches]);
  } else if (typeof logins.findLogins === "function") {
    raw = dedupeLogins([
      logins.findLogins(HTTPS_ORIGIN, null as unknown as string, REALM),
      logins.findLogins(LEGACY_ORIGIN, null as unknown as string, REALM),
    ]);
  } else {
    throw new Error("Login manager cannot query credentials");
  }
  const filtered = (Array.isArray(raw) ? raw : []).filter(matchesGlossaLogin);
  hydrateCacheFromList(filtered);
  return filtered;
}

/**
 * Ensure the in-memory secret cache has been populated asynchronously from
 * `Services.logins` (required on Zotero 11 / Firefox 153 where synchronous
 * `findLogins` is deprecated or removed).
 */
export async function ensureSecretsLoaded(force = false): Promise<boolean> {
  if (cacheHydrated && !force) return true;
  try {
    await queryGlossaLoginsAsync();
    return true;
  } catch (error) {
    ztoolkit.log("[Glossa] cannot hydrate secrets", error);
    return false;
  }
}

export function getSecret(name: SecretName): string {
  if (cacheHydrated || secretCache.has(name)) {
    return secretCache.get(name) || "";
  }
  const logins = Services.logins as LoginManager;
  if (!hasAsyncLoginRead(logins) && typeof logins?.findLogins === "function") {
    try {
      const password = findLoginSync(name)?.password || "";
      if (password) secretCache.set(name, password);
      return password;
    } catch (error) {
      // e.g. the user cancelled the primary-password prompt
      ztoolkit.log(`[Glossa] cannot read ${name}`, error);
      return "";
    }
  }
  return secretCache.get(name) || "";
}

/**
 * Legacy synchronous strict read (used when only synchronous `findLogins`
 * exists). On Zotero 11 / Firefox 153 async callers should use
 * `getSecretStrictAsync`.
 */
export function getSecretStrict(name: SecretName): string {
  if (cacheHydrated) {
    return secretCache.get(name) || "";
  }
  const logins = Services.logins as LoginManager;
  if (!hasAsyncLoginRead(logins) && typeof logins?.findLogins === "function") {
    const password = findLoginSync(name)?.password || "";
    if (password) secretCache.set(name, password);
    return password;
  }
  throw new Error("Login manager credentials have not been loaded yet");
}

/**
 * Strict asynchronous credential read used during profile save/switch
 * operations: throws if the login store is locked or inaccessible so callers
 * abort instead of mistaking a read failure for an intentionally empty key.
 */
export async function getSecretStrictAsync(name: SecretName): Promise<string> {
  const list = await queryGlossaLoginsAsync();
  return pickPreferredLogin(list, name)?.password || "";
}

async function setSecretUnlocked(name: SecretName, value: string) {
  const logins = Services.logins as LoginManager;
  const list = await queryGlossaLoginsAsync();
  const matches = list.filter((login) => login.username === name);
  const existing = pickPreferredLogin(list, name);

  const removeOne = async (entry: nsILoginInfo) => {
    if (typeof logins.removeLoginAsync === "function") {
      await logins.removeLoginAsync(entry);
    } else if (typeof logins.removeLogin === "function") {
      logins.removeLogin(entry);
    } else {
      throw new Error("Login manager cannot remove credentials");
    }
  };

  const removeExtras = async (keep: nsILoginInfo) => {
    const keepOrigin = loginOriginOf(keep);
    for (const entry of matches) {
      if (entry === keep || loginOriginOf(entry) === keepOrigin) continue;
      try {
        await removeOne(entry);
      } catch (error) {
        ztoolkit.log(`[Glossa] could not prune duplicate login ${name}`, error);
      }
    }
  };

  // Only an explicit clear should remove a login. A replacement must not lose
  // the original if the login manager cannot save the new value.
  if (!value) {
    for (const entry of matches) {
      await removeOne(entry);
    }
    secretCache.delete(name);
    return;
  }

  const existingOrigin = loginOriginOf(existing) || HTTPS_ORIGIN;
  if (existing?.password === value && existingOrigin === HTTPS_ORIGIN) {
    await removeExtras(existing);
    secretCache.set(name, value);
    return;
  }

  const LoginInfo = Components.Constructor(
    "@mozilla.org/login-manager/loginInfo;1",
    "nsILoginInfo",
    "init",
  );
  const makeLogin = (origin: string) =>
    new LoginInfo(origin, null, REALM, name, value, "", "");

  if (existing) {
    if (typeof logins.modifyLoginAsync === "function") {
      try {
        await logins.modifyLoginAsync(existing, makeLogin(HTTPS_ORIGIN));
      } catch (error) {
        if (isAuthOrLockError(error) || existingOrigin === HTTPS_ORIGIN) {
          throw error;
        }
        try {
          await logins.modifyLoginAsync(existing, makeLogin(existingOrigin));
        } catch (retryError) {
          if (
            isAuthOrLockError(retryError) ||
            typeof logins.addLoginAsync !== "function" ||
            typeof logins.removeLoginAsync !== "function"
          ) {
            throw retryError;
          }
          // Add the new https:// record before removing the legacy chrome:// one
          // so the stored key is never lost if saving fails.
          await logins.addLoginAsync(makeLogin(HTTPS_ORIGIN));
          try {
            await logins.removeLoginAsync(existing);
          } catch (cleanupError) {
            ztoolkit.log(
              `[Glossa] could not remove legacy login ${name}`,
              cleanupError,
            );
          }
        }
      }
    } else if (typeof logins.modifyLogin === "function") {
      logins.modifyLogin(existing, makeLogin(existingOrigin));
    } else if (
      typeof logins.addLoginAsync === "function" &&
      typeof logins.removeLoginAsync === "function"
    ) {
      if (existingOrigin !== HTTPS_ORIGIN) {
        await logins.addLoginAsync(makeLogin(HTTPS_ORIGIN));
        try {
          await logins.removeLoginAsync(existing);
        } catch (cleanupError) {
          ztoolkit.log(
            `[Glossa] could not remove legacy login ${name}`,
            cleanupError,
          );
        }
      } else {
        await logins.removeLoginAsync(existing);
        await logins.addLoginAsync(makeLogin(HTTPS_ORIGIN));
      }
    } else {
      throw new Error("Login manager cannot modify credentials");
    }
    await removeExtras(existing);
  } else if (typeof logins.addLoginAsync === "function") {
    try {
      await logins.addLoginAsync(makeLogin(HTTPS_ORIGIN));
    } catch (error) {
      if (isAuthOrLockError(error)) throw error;
      await logins.addLoginAsync(makeLogin(LEGACY_ORIGIN));
    }
  } else if (typeof logins.addLogin === "function") {
    logins.addLogin(makeLogin(HTTPS_ORIGIN));
  } else {
    throw new Error("Login manager cannot store credentials");
  }
  secretCache.set(name, value);
  cacheHydrated = true;
}

export async function setSecret(name: SecretName, value: string) {
  return runSecretMutation(() => setSecretUnlocked(name, value));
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
  return runSecretMutation(async () => {
    const list = await queryGlossaLoginsAsync();
    const prevFirst = pickPreferredLogin(list, first[0])?.password || "";
    await setSecretUnlocked(first[0], first[1]);
    try {
      await setSecretUnlocked(second[0], second[1]);
    } catch (error) {
      try {
        await setSecretUnlocked(first[0], prevFirst);
      } catch (rollbackError) {
        ztoolkit.log(
          `[Glossa] failed to roll back ${first[0]} after ${second[0]} write error`,
          rollbackError,
        );
      }
      throw error;
    }
  });
}

/**
 * Hydrate stored credentials into the in-memory cache at startup and migrate
 * any legacy Glossa 0.1 keys out of `prefs.js`.
 */
export async function migrateLegacySecrets() {
  const logins = Services.logins as LoginManager;
  if (logins.initializationPromise) {
    await logins.initializationPromise;
  }
  let existingList: nsILoginInfo[] | undefined;
  try {
    existingList = await queryGlossaLoginsAsync();
  } catch (error) {
    ztoolkit.log("[Glossa] initial login hydration failed", error);
  }
  for (const name of SECRET_NAMES) {
    const pref = `${config.prefsPrefix}.${name}`;
    const legacy = Zotero.Prefs.get(pref, true);
    if (legacy === undefined) continue;
    try {
      // A locked login store is not an empty one. Let lookup errors preserve
      // the legacy preference instead of overwriting a newer saved login.
      const list = existingList ?? (await queryGlossaLoginsAsync());
      if (
        typeof legacy === "string" &&
        legacy &&
        !list.some((login) => login.username === name)
      ) {
        await setSecret(name, legacy);
      }
      Zotero.Prefs.clear(pref, true);
    } catch (error) {
      // Keep the pref so the key is not lost; retry on next startup.
      ztoolkit.log(`[Glossa] could not migrate ${name}`, error);
    }
  }
}
