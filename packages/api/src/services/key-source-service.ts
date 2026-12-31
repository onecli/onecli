import { db, type Prisma } from "@onecli/db";
import { ServiceError } from "./errors";
import {
  requireWorkspaceManagement,
  type ManagementCaller,
} from "./workspace-management-guard";

/**
 * A key whose value is read from a secret manager: the provider in
 * `value_source`, the reference in `source_ref`, and the names a person
 * picked it by in `metadata.sourceLabel`. The value itself is never stored
 * or read here: the gateway reads it at request time, through the key's
 * own vault (`apps/gateway/crates/external-source`).
 *
 * Pointing a key at an item is reading that item through the gateway, so
 * it is for who manages the vault, and only while the vault has that
 * source connected (`assertMaySetSource`).
 */

/** Where a key reads its value, as the services answer it. */
export interface KeySourceView {
  provider: string;
  ref: string;
  /** The names at pick time, for display. Null: none were kept. */
  label: string[] | null;
}

/** The issue of a create, a new value or a restore whose source is gone. */
export const SOURCE_NOT_CONNECTED = "source_not_connected";

/** The issue of a move of a key that reads from a source. */
export const SOURCE_KEY_NOT_MOVABLE = "source_key_not_movable";

/**
 * The columns a key's value source writes, all three every time so no
 * old reference outlives a change. A 1Password key writes its reference
 * to `onepassword_ref` too, for gateways that read only that column while
 * a deploy rolls out.
 */
export const sourceColumns = (
  source: { provider: string; ref: string } | null,
) => ({
  valueSource: source?.provider ?? "inline",
  sourceRef: source?.ref ?? null,
  opRef: source?.provider === "onepassword" ? source.ref : null,
});

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const strings = (v: unknown): string[] | null =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((part): part is string => typeof part === "string")
    ? v
    : null;

/**
 * The names a key was picked by: `metadata.sourceLabel`, or the
 * `opDisplay` (vault, item, field) a 1Password key made before it kept.
 */
export const sourceLabelOf = (metadata: Prisma.JsonValue): string[] | null => {
  if (!isRecord(metadata)) return null;
  const label = strings(metadata.sourceLabel);
  if (label) return label;
  const display = metadata.opDisplay;
  if (!isRecord(display)) return null;
  return strings(
    [display.vault, display.item, display.field].filter(
      (part) => typeof part === "string" && part.length > 0,
    ),
  );
};

/** A key's source, from its row. Null: a pasted value. */
export const keySourceOf = (row: {
  valueSource: string;
  sourceRef: string | null;
  opRef: string | null;
  metadata: Prisma.JsonValue;
}): KeySourceView | null =>
  row.valueSource === "inline"
    ? null
    : {
        provider: row.valueSource,
        // A 1Password key made before `source_ref` holds its reference in
        // `onepassword_ref` only. The gateway reads them the same way.
        ref: row.sourceRef ?? row.opRef ?? "",
        label: sourceLabelOf(row.metadata),
      };

const notConnected = (): ServiceError => {
  const message =
    "That secret manager is not connected to this vault. Connect it first.";
  return new ServiceError("CONFLICT", message, [
    { field: "source", issue: SOURCE_NOT_CONNECTED, message },
  ]);
};

/** Refuses a source the vault has not connected (409). */
const assertSourceConnected = async (
  organizationId: string,
  vaultId: string,
  provider: string,
): Promise<void> => {
  const connected = await db.vaultConnection.findFirst({
    where: { workspaceId: vaultId, provider, workspace: { organizationId } },
    select: { id: true },
  });
  if (!connected) throw notConnected();
};

/**
 * Whether `caller` may point a key of `vaultId` at an item of `provider`:
 * they manage the vault (404 outside it, 403 when they only use it), and
 * the vault has that source connected (409).
 */
export const assertMaySetSource = async (
  caller: ManagementCaller & { organizationId: string },
  vaultId: string,
  provider: string,
): Promise<void> => {
  await requireWorkspaceManagement(caller, vaultId);
  await assertSourceConnected(caller.organizationId, vaultId, provider);
};

/** The refusal of a move: a key's source belongs to its vault. */
export const sourceKeyNotMovable = (): ServiceError => {
  const message =
    "This key reads its value from a secret manager connected to its vault. Add it again in the other vault.";
  return new ServiceError("UNPROCESSABLE", message, [
    { field: "vaultId", issue: SOURCE_KEY_NOT_MOVABLE, message },
  ]);
};

/**
 * How many live keys of one vault read from each provider, for a
 * source's `usedBy`.
 */
export const keysUsingSources = async (
  organizationId: string,
  vaultId: string,
): Promise<Map<string, number>> => {
  const rows = await db.secret.groupBy({
    by: ["valueSource"],
    where: {
      workspaceId: vaultId,
      workspace: { organizationId },
      scope: "workspace",
      deletedAt: null,
      NOT: { valueSource: "inline" },
    },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.valueSource, row._count._all]));
};
