/**
 * An old API key (`oc_` or `oc_org_` and 64 hex) for a test, stored the only
 * way one is stored: a managing key row that holds its hash.
 *
 * Both modules are loaded on first use, not at import: a pg suite pins its
 * env and then imports its subject (`await import(...)`), and this must read
 * the same module instances. The suite must set `CREDENTIAL_PEPPER_SECRET`
 * (32 characters or more) before that import, or no key can be hashed.
 */

/** What an old key could do: every route, the approval ones included. */
export const OLD_KEY_PERMISSIONS = ["manage", "approve"] as const;

/**
 * A token in the old shape, built from two hex characters repeated so no
 * key-shaped literal sits in a test file. A key's hash is unique in the
 * whole database: give each file its own pairs.
 */
export const oldKeyToken = (
  pair: string,
  scope: "workspace" | "organization" = "workspace",
): string => {
  if (!/^[0-9a-f]{2}$/.test(pair)) {
    throw new Error("oldKeyToken takes two lowercase hex characters");
  }
  return `${scope === "organization" ? "oc_org_" : "oc_"}${pair.repeat(32)}`;
};

export interface OldKeySeed {
  /** The whole token, in the old shape. */
  key: string;
  userId: string;
  organizationId: string;
  /** The one workspace an `oc_` key reaches. null for an `oc_org_` key. */
  workspaceId: string | null;
  /** The row's id. Left out, the database makes one. */
  id?: string;
}

/** Writes the key's row and answers its id. */
export const seedOldKey = async (seed: OldKeySeed): Promise<string> => {
  const { db } = await import("@onecli/db");
  const { hashCredential } = await import("../lib/credentials");
  const row = await db.managingKey.create({
    data: {
      ...(seed.id ? { id: seed.id } : {}),
      organizationId: seed.organizationId,
      userId: seed.userId,
      secretHash: hashCredential(seed.key),
      name: `Older key ${seed.key.slice(-4)}`,
      permissions: [...OLD_KEY_PERMISSIONS],
      createdVia: "migrated",
      legacyWorkspaceId: seed.workspaceId,
    },
    select: { id: true },
  });
  return row.id;
};
