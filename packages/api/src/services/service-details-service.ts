import { accessLimitSchema } from "../validations/policy";
import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import {
  isHeaderInjection,
  isParamInjection,
  isPathRegexInjection,
  isPathTemplateInjection,
} from "../validations/secret";
import {
  extractConnectedWith,
  extractKeyId,
  extractKeyOwner,
} from "../lib/connection-display";
import type { FormConnectMethod } from "../lib/connection-display";
import { getService } from "./service-service";
import type { ServiceView } from "./service-service";
import { activeMembershipWhere } from "./organization-service";
import type { VaultCaller } from "./vault-service";

/**
 * The service page's extra lines: how the gateway sends a key, who added
 * it, and which key an app holds. Only the read of one service carries
 * them, so the lists stay as narrow as `service-service.ts` keeps them.
 *
 * Zero credentials: a key's select below reads `injectionConfig` and the
 * `authMode` word of `metadata`. Never `encryptedValue`, the source columns
 * or `credentials`. From the config only a header or parameter name and a
 * scheme word reach the answer, the value as dots, so neither a value nor
 * a key a person typed into a format can. An app's select reads `metadata`
 * alone, and only its masked key id and whose key it is (an account id, a
 * user's name) reach the answer.
 */

export const MASK = "••••";

export interface ServiceDetailsView extends ServiceView {
  /** How the gateway sends the key, the value masked. null: an app, or not known. */
  sentAs: string | null;
  /** Who added it. null: not known, or that person is no longer in the organization. */
  addedBy: { name: string } | null;
  /** Which key an app holds, masked as its connection records it
   *  (`AKIA...MPLE`). null: a key, or an app that records none. */
  keyId: string | null;
  /** The provider account an app's key belongs to (AWS: the account id).
   *  null: a key, or an app that records none. */
  keyAccount: string | null;
  /** The provider user an app's key belongs to (AWS: the IAM user's name).
   *  null: a key, or an app that records none. */
  keyUser: string | null;
  /** The form an app was connected in: a pasted key or account details.
   *  null: a key, an app that signed in, or one connected before this was
   *  recorded. */
  connectedWith: FormConnectMethod | null;
  /** Which part of an app's account agents reach, whatever its permissions
   *  say. null: all of it, or a key. */
  accessLimit: ServiceAccessLimit | null;
}

/** The calendars agents reach. Empty: none of them. */
export interface ServiceAccessLimit {
  calendars: string[];
}

/**
 * The stored limit as a person reads it. The gateway refuses every request
 * under a value it cannot apply, so any such value reads as no calendar at
 * all, never as no limit.
 */
export const accessLimitView = (
  stored: Prisma.JsonValue | undefined,
): ServiceAccessLimit | null => {
  if (stored === null || stored === undefined) return null;
  const read = accessLimitSchema.safeParse(stored);
  return {
    calendars:
      read.success && "calendars" in read.data
        ? (read.data.calendars ?? [])
        : [],
  };
};

/**
 * The scheme word in front of the value (`Bearer`, `Token`, `Basic`), and
 * nothing else of a format. A format is free text a person wrote, and could
 * hold a literal key, so any other shape shows dots only.
 */
const SCHEME = /^([A-Za-z][A-Za-z0-9-]{0,19}) \{value\}$/;

const masked = (format: string | undefined): string => {
  const scheme = format === undefined ? null : SCHEME.exec(format.trim());
  return scheme ? `${scheme[1]} ${MASK}` : MASK;
};

/**
 * The line the gateway's `build_injections` (inject/src/secret_inject.rs)
 * puts on a request for this key, with the value as dots. Reads the stored
 * config only: never the value.
 */
export const sentAsOf = (
  type: string,
  injectionConfig: Prisma.JsonValue,
  metadata: Prisma.JsonValue,
): string | null => {
  if (type === "anthropic") {
    const authMode =
      metadata !== null &&
      typeof metadata === "object" &&
      !Array.isArray(metadata) &&
      metadata.authMode === "oauth";
    return authMode ? `Authorization: Bearer ${MASK}` : `x-api-key: ${MASK}`;
  }
  if (type === "openai") return `Authorization: Bearer ${MASK}`;
  if (type !== "generic") return null;
  const config = injectionConfig;
  if (isHeaderInjection(config))
    return `${config.headerName}: ${masked(config.valueFormat)}`;
  if (isParamInjection(config)) return `?${config.paramName}=${MASK}`;
  // A path template is free text too: say where the value goes, not the path.
  if (isPathTemplateInjection(config) || isPathRegexInjection(config))
    return "In the URL path";
  return null;
};

/**
 * A person's name as the organization shows it, or null when they left it.
 * Never their email: anyone who can use the vault reads this, a plain
 * member too, and the public build shows a plain member nobody's email. A
 * person with no name is "A member".
 */
const memberName = async (
  organizationId: string,
  userId: string | null,
): Promise<{ name: string } | null> => {
  if (userId === null) return null;
  const member = await db.organizationMember.findFirst({
    where: { organizationId, userId, ...activeMembershipWhere },
    select: { user: { select: { name: true } } },
  });
  if (!member) return null;
  return { name: member.user.name?.trim() || "A member" };
};

/** One service for its own page: `getService` plus how it is sent, who
 *  added it and which key an app holds. */
export const getServiceDetails = async (
  caller: VaultCaller,
  serviceId: string,
): Promise<ServiceDetailsView> => {
  // Fences the organization and checks the vault, as every service read does.
  const view = await getService(caller, serviceId);
  if (view.kind === "app") {
    const connection = await db.appConnection.findFirst({
      where: {
        id: view.id,
        scope: "workspace",
        deletedAt: null,
        workspace: { organizationId: caller.organizationId },
      },
      select: { metadata: true, accessLimit: true },
    });
    const owner = extractKeyOwner(connection?.metadata);
    return {
      ...view,
      sentAs: null,
      addedBy: null,
      keyId: extractKeyId(connection?.metadata),
      keyAccount: owner.account,
      keyUser: owner.user,
      connectedWith: extractConnectedWith(connection?.metadata),
      accessLimit: accessLimitView(connection?.accessLimit),
    };
  }
  const row = await db.secret.findFirst({
    where: {
      id: view.id,
      scope: "workspace",
      deletedAt: null,
      workspace: { organizationId: caller.organizationId },
    },
    select: {
      type: true,
      injectionConfig: true,
      metadata: true,
      // The first version names who set the first value. A key from before
      // versions has none, and is "not known".
      versions: {
        orderBy: { version: "asc" },
        take: 1,
        select: { createdByUserId: true },
      },
    },
  });
  if (!row)
    return {
      ...view,
      sentAs: null,
      addedBy: null,
      keyId: null,
      keyAccount: null,
      keyUser: null,
      connectedWith: null,
      accessLimit: null,
    };
  return {
    ...view,
    sentAs: sentAsOf(row.type, row.injectionConfig, row.metadata),
    addedBy: await memberName(
      caller.organizationId,
      row.versions[0]?.createdByUserId ?? null,
    ),
    keyId: null,
    keyAccount: null,
    keyUser: null,
    connectedWith: null,
    accessLimit: null,
  };
};
