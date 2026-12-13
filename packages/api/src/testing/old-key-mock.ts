/**
 * Old API keys for a unit test whose `@onecli/db` is a stand-in.
 *
 * Sign-in finds an old key by the hash of its whole token
 * (`authenticateManagingKey`), so a stand-in database has to answer that
 * read with a row that holds the real hash. `mockedOldKeys` is the
 * `managingKey` part of such a stand-in. The real sign-in code then runs
 * against it: no auth function is mocked.
 *
 * The suite must set `CREDENTIAL_PEPPER_SECRET` (32 characters or more)
 * before its subject is imported, or no key can be hashed. Make the tokens
 * with `oldKeyToken` from `./old-key`.
 *
 * `credentials` is loaded on first use, not at import, so this reads the
 * same module instance as the subject under test.
 */
import { OLD_KEY_PERMISSIONS } from "./old-key";

export interface MockedOldKey {
  /** The whole token, in the old shape. */
  key: string;
  userId: string;
  organizationId: string;
  /** The one workspace an `oc_` key reaches. null for an `oc_org_` key. */
  workspaceId: string | null;
  /** The row's id. Left out, `key-` and the key's place in the list. */
  id?: string;
}

/** The one read of a key that sign-in makes: by the hashes a token may have. */
interface KeyRead {
  where: { secretHash?: { in: string[] } };
}

/**
 * The `managingKey` part of a stand-in database that holds `keys`.
 *
 * `findFirst` answers sign-in's read by hash with the key's row, and `null`
 * for an unknown token and for any other read. `updateMany` takes the note
 * of a key's last use and changes nothing.
 */
export const mockedOldKeys = (keys: readonly MockedOldKey[]) => ({
  findFirst: async ({ where }: KeyRead) => {
    const asked = where.secretHash?.in;
    if (!asked) return null;
    const { hashCredential } = await import("../lib/credentials");
    for (const [at, key] of keys.entries()) {
      const secretHash = hashCredential(key.key);
      if (!asked.includes(secretHash)) continue;
      return {
        id: key.id ?? `key-${String(at + 1)}`,
        organizationId: key.organizationId,
        userId: key.userId,
        secretHash,
        permissions: [...OLD_KEY_PERMISSIONS],
        legacyWorkspaceId: key.workspaceId,
        createdVia: "migrated",
        expiresAt: null,
        revokedAt: null,
      };
    }
    return null;
  },
  updateMany: async () => ({ count: 0 }),
});
