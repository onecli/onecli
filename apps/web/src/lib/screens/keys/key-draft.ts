import type { NewKeyDraft } from "./new-key-form";
import {
  DEFAULT_KEY_EXPIRY,
  DEFAULT_KEY_PERMISSIONS,
  KEY_NAME_MAX,
  KEY_PERMISSION_WORDS,
  isKeyExpiryChoice,
} from "./key-words";

/**
 * What the person typed in "New API key", kept for this tab while they
 * sign in again. Only the name, the permissions and the expiry are kept:
 * none of them is a secret, and a key itself never comes near this file.
 */

const STORAGE_KEY = "onecli:new-api-key-draft";

export const EMPTY_KEY_DRAFT: NewKeyDraft = {
  name: "",
  permissions: DEFAULT_KEY_PERMISSIONS,
  expiry: DEFAULT_KEY_EXPIRY,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The tab's storage, or null where there is none (a server render, a
 *  browser that refuses it). */
const storage = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
};

/** Keeps the draft for `orgId` until this tab reads it back or closes. */
export const parkKeyDraft = (orgId: string, draft: NewKeyDraft): void => {
  try {
    storage()?.setItem(
      STORAGE_KEY,
      JSON.stringify({
        orgId,
        name: draft.name,
        permissions: draft.permissions,
        expiry: draft.expiry,
      }),
    );
  } catch {
    // No room, or no storage: the person types the name again.
  }
};

/**
 * Reads a parked draft back, once: it is removed as it is read. Null when
 * there is none, when it was parked in another organization, or when what
 * is stored is not a draft (anything can write to a tab's storage).
 */
export const takeKeyDraft = (orgId: string): NewKeyDraft | null => {
  const store = storage();
  if (!store) return null;
  let raw: string | null;
  try {
    raw = store.getItem(STORAGE_KEY);
    store.removeItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.orgId !== orgId) return null;
  const { name, permissions, expiry } = parsed;
  if (typeof name !== "string" || name.length > KEY_NAME_MAX) return null;
  if (typeof expiry !== "string" || !isKeyExpiryChoice(expiry)) return null;
  if (!Array.isArray(permissions)) return null;
  return {
    name,
    expiry,
    permissions: KEY_PERMISSION_WORDS.map((words) => words.value).filter(
      (value) => permissions.includes(value),
    ),
  };
};
