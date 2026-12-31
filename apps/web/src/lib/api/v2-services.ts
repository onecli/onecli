import type { z } from "zod";
import type {
  createServiceBodySchema,
  serviceDetailsSchema,
  serviceSchema,
  permissionsSchema,
} from "@onecli/api/lib/openapi/services";
import { inOrganization } from "./in-organization";
import {
  v2Delete,
  v2Get,
  v2Page,
  v2Patch,
  v2Post,
  v2Put,
  type V2Page,
} from "./v2-client";
import type { KeyValueInput } from "./v2-sources";
import type { PermissionWrite } from "@onecli/api/lib/permission-levels";
import type { SourceProvider } from "@onecli/api/services/source-providers";

/**
 * `/v2/vaults/{id}/services`, `/v2/services/{id}` and its permissions, for the
 * screens. A service is an app or a key in a vault. No answer here has a
 * field for a key's value: the API never sends one back.
 */
export type Service = z.infer<typeof serviceSchema>;
/**
 * One service as `GET /v2/services/{id}` answers: a `Service`, plus how a key is
 * sent and who added it. A write's answer is a plain `Service`, put in the
 * same cache entry until the read comes back, so both extras may be
 * missing for a moment.
 */
export type ServiceDetails = Service &
  Partial<
    Pick<
      z.infer<typeof serviceDetailsSchema>,
      | "sentAs"
      | "addedBy"
      | "keyId"
      | "keyAccount"
      | "keyUser"
      | "connectedWith"
      | "accessLimit"
    >
  >;
type PermissionsWire = z.infer<typeof permissionsSchema>;

/**
 * What `GET /v2/services/{id}/permissions` answers. Each tool may come with a
 * human `name` and a `description` (newer API); a screen falls back to the
 * tool's id without them. `granted` and `notGranted` say what the connection
 * holds at its app (newer API too): without them every tool is the
 * connection's to use. `fallsTo` is newer still.
 */
export type ServicePermissions = Omit<
  PermissionsWire,
  "tools" | "notGranted" | "grantSetAtApp"
> & {
  tools: (Omit<
    PermissionsWire["tools"][number],
    "name" | "description" | "granted" | "fallsTo"
  > & {
    name?: string;
    description?: string;
    granted?: boolean;
    fallsTo?: PermissionsWire["tools"][number]["fallsTo"];
  })[];
  notGranted?: (Omit<PermissionsWire["notGranted"][number], "tools"> & {
    /** The tools the permission would add (newer API still). */
    tools?: string[];
  })[];
  /** The app's sign-in asks for nothing: its permissions are set on the
   *  app at its provider (newer API still). */
  grantSetAtApp?: boolean;
};

/** allow: always allowed. ask: needs approval. never: refused. */
export type PermissionLevel = NonNullable<ServicePermissions["service"]>;

/** What `PUT /v2/services/{id}/permissions` takes. */
export type PermissionsWrite = PermissionWrite;

/**
 * A key to add: what `POST /v2/vaults/{id}/services` takes for an API key or
 * an LLM key. An app is not made by this call (the API answers 422): it is
 * connected in its own flow.
 */
export type NewKey = Exclude<
  z.input<typeof createServiceBodySchema>,
  { kind: "app" }
>;

/** The page size the list asks for: the API's own default. */
export const SERVICES_PAGE_SIZE = 50;

/** What a list of a vault's services is narrowed to: one kind, or the
 *  keys that read from one secret manager. */
export interface ServiceListFilter {
  kind?: Service["kind"] | null;
  source?: SourceProvider | null;
}

const serviceUrl = (id: string) => `/services/${encodeURIComponent(id)}`;

/** One page of a vault's services, newest first, narrowed to one kind or
 *  to one secret manager's keys. `limit`: the page size, for a read that
 *  needs only the first rows. */
export const list = (
  vaultId: string,
  {
    cursor = null,
    kind = null,
    source = null,
    limit = SERVICES_PAGE_SIZE,
  }: ServiceListFilter & { cursor?: string | null; limit?: number } = {},
  /** The organization to read, where the URL names none. */
  organizationId?: string,
): Promise<V2Page<Service>> =>
  v2Page<Service>(
    `/vaults/${encodeURIComponent(vaultId)}/services`,
    {
      cursor: cursor || undefined,
      kind: kind ?? undefined,
      source: source ?? undefined,
      limit: String(limit),
    },
    // Left out: the page's own organization. Named: that one, and an
    // empty name is refused, never read as "the page's".
    organizationId === undefined ? undefined : inOrganization(organizationId),
  );

export const get = (id: string): Promise<ServiceDetails> =>
  v2Get<ServiceDetails>(serviceUrl(id));

/**
 * Adds a key to a vault. The body holds the key's value: it goes to the
 * API once and no answer brings it back. `idempotencyKey` makes a repeated
 * call (a double click, a retry after a dropped answer) add one key.
 */
export const create = (
  vaultId: string,
  key: NewKey,
  idempotencyKey: string,
): Promise<Service> =>
  v2Post<Service>(`/vaults/${encodeURIComponent(vaultId)}/services`, key, {
    idempotencyKey,
  });

/** Gives a service a new name: a key's name, an app's label. Nothing else
 *  about it changes. A name another service in the vault has answers 409. */
export const renameService = (id: string, name: string): Promise<Service> =>
  v2Patch<Service>(serviceUrl(id), { name });

/** Lets the gateway send this service over plain http://, or stops it. One
 *  field per call: the API takes exactly one change. */
export const setPlainHttp = (
  id: string,
  allowPlainHttp: boolean,
): Promise<Service> => v2Patch<Service>(serviceUrl(id), { allowPlainHttp });

/** Turns a service on or off for agent sessions. */
export const setEnabled = (id: string, enabled: boolean): Promise<Service> =>
  v2Patch<Service>(serviceUrl(id), { enabled });

export const remove = (id: string): Promise<void> => v2Delete(serviceUrl(id));

/** One page of a vault's deleted services (Recently deleted), the last
 *  deleted first. Each carries `deletedAt` and `purgeAt`. */
export const listDeleted = (
  vaultId: string,
  cursor: string | null = null,
): Promise<V2Page<Service>> =>
  v2Page<Service>(`/vaults/${encodeURIComponent(vaultId)}/services`, {
    deleted: "true",
    cursor: cursor || undefined,
    limit: String(SERVICES_PAGE_SIZE),
  });

/** Brings a deleted service back, with the permissions it had. */
export const restore = (id: string): Promise<Service> =>
  v2Post<Service>(`${serviceUrl(id)}/restore`);

/** Destroys a deleted service for good. A live service answers 409. */
export const destroy = (id: string): Promise<void> =>
  v2Delete(`${serviceUrl(id)}?destroy=true`);

export const permissions = (id: string): Promise<ServicePermissions> =>
  v2Get<ServicePermissions>(`${serviceUrl(id)}/permissions`);

/**
 * Sets a key's value, as a new version: a pasted value, or the source it
 * reads it from. `version` is the one the person read: a newer one answers
 * 409 and nothing changes. A pasted value goes to the API once and the
 * answer never brings it back.
 */
export const replaceValue = (
  id: string,
  value: KeyValueInput,
  version: number,
): Promise<ServiceDetails> =>
  v2Put<ServiceDetails>(`${serviceUrl(id)}/value`, value, {
    headers: { "If-Match": `"${String(version)}"` },
  });

/**
 * Asks the service's app again what its stored key may do, for an app whose
 * permissions are set at the app itself (AWS). The answer is the service's
 * permissions as they read now.
 */
export const refreshPermissions = (id: string): Promise<ServicePermissions> =>
  v2Post<ServicePermissions>(`${serviceUrl(id)}/permissions/refresh`);

export const putPermissions = (
  id: string,
  write: PermissionsWrite,
): Promise<ServicePermissions> =>
  v2Put<ServicePermissions>(`${serviceUrl(id)}/permissions`, write);
