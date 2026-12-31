import { firstFreeName } from "./free-name";

// Pure, dependency-free display helpers for app connections. Client
// components import these, so this module must never import the DB, the
// crypto provider, or any service graph; keep it leaf-only.

/** RFC 1123 host: dot-separated LDH labels, lowercase, at least two of them. */
const BARE_HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** Longest hostname the DNS allows. */
const MAX_HOSTNAME_CHARS = 253;

/**
 * Whether `host` is a bare lowercase hostname and nothing else: no scheme,
 * port, path, userinfo, query or fragment, and at least one dot. The gate
 * for any host about to be rendered as `https://<host>` for a person to
 * follow (a stored bound host, for instance), so a value with a `/`, `@`,
 * `?` or `#` in it is never handed out as a destination.
 */
export const isBareHostname = (host: string): boolean =>
  host.length <= MAX_HOSTNAME_CHARS && BARE_HOSTNAME.test(host);

/** A JSON value (a column, a provider's answer) as a plain object, or null
 *  for any other JSON shape. */
export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** The human label for a connection: email, else username, else name. */
export const extractLabel = (
  metadata?: Record<string, unknown>,
): string | null => {
  const email = metadata?.email;
  const username = metadata?.username;
  const name = metadata?.name;
  if (typeof email === "string" && email) return email;
  if (typeof username === "string" && username) return username;
  if (typeof name === "string" && name) return name;
  return null;
};

/** What the place an account lives in is called: its workspace, its
 *  organization or its business account, else the tenant host it is bound
 *  to. Null when none is known. */
const placeName = (metadata: unknown): string | null => {
  const record = asRecord(metadata);
  const name = [
    record?.workspaceName,
    record?.organizationName,
    record?.accountName,
    record?.[BOUND_HOST_METADATA_KEY],
  ].find((value) => typeof value === "string" && value !== "");
  return typeof name === "string" ? name : null;
};

/** An account's name with its place, for a name two accounts share. */
const nameInPlace = (name: string, place: string | null): string =>
  place !== null && place !== name ? `${name} (${place})` : name;

/** Whether a label is `name`, or `name` with the number a taken one gets. */
const isNumbered = (label: string, name: string): boolean =>
  label.startsWith(name) && /^( \d+)?$/.test(label.slice(name.length));

/**
 * The label a reconnect writes. A name the user chose survives. One made
 * here (the provider's name for the account, with the place or the number
 * that told it from another) follows the account now signed in, so a
 * different account never wears the old one's name. No new identity (a bare
 * token persist) keeps the label.
 */
export const reconnectLabel = (
  existing: { label: string | null; metadata: unknown },
  metadata: Record<string, unknown> | undefined,
): string | null => {
  const { label } = existing;
  const fresh = extractLabel(metadata);
  if (!fresh) return label;
  const previous = extractLabel(asRecord(existing.metadata) ?? undefined);
  if (label === null || label === previous) return fresh;
  if (previous === null) return label;
  const heldPlace = placeName(existing.metadata);
  const made = [previous, nameInPlace(previous, heldPlace)].some((name) =>
    isNumbered(label, name),
  );
  if (!made) return label;
  const place = placeName(metadata);
  return fresh === previous && place === heldPlace
    ? label
    : nameInPlace(fresh, place);
};

/**
 * The short tags a connection shows beside its name (a GitHub App's repos, a
 * provider region), from non-secret metadata of any JSON shape.
 */
export const connectionTags = (metadata: unknown): string[] => {
  const raw = asRecord(metadata)?.tags;
  return Array.isArray(raw)
    ? raw.filter((t): t is string => typeof t === "string")
    : [];
};

/** Where a database connection points: its non-secret connect fields. */
export interface DatabaseTarget {
  host: string;
  port: number;
  database: string;
  username: string;
}

/** The metadata key a database connection records its target under. */
export const DATABASE_TARGET_METADATA_KEY = "target";

/** The TLS modes the gateway dials a database with (`dbproxy::TlsMode`).
 *  `disable` is an explicit choice for a server with SSL off. */
export const DATABASE_TLS_MODES = [
  "verify-full",
  "require",
  "disable",
] as const;
export type DatabaseTlsMode = (typeof DATABASE_TLS_MODES)[number];

/** The tag each TLS mode records on a database connection, which every
 *  card reads. One table, so the form, the cards and a reconnect agree. */
export const DATABASE_TLS_TAGS: Record<DatabaseTlsMode, string> = {
  "verify-full": "TLS verified",
  require: "TLS",
  disable: "No TLS",
};

/** The TLS mode a database connection was saved with, read back from its
 *  tags; null for a connection without one. */
export const databaseTlsModeFromTags = (
  tags: readonly string[],
): DatabaseTlsMode | null =>
  DATABASE_TLS_MODES.find((mode) => tags.includes(DATABASE_TLS_TAGS[mode])) ??
  null;

/**
 * A database connection's target from non-secret metadata of any JSON shape,
 * or null (an older connection saved before the target was recorded).
 */
export const extractDatabaseTarget = (
  metadata: unknown,
): DatabaseTarget | null => {
  const raw = asRecord(asRecord(metadata)?.[DATABASE_TARGET_METADATA_KEY]);
  if (!raw) return null;
  const { host, port, database, username } = raw;
  if (
    typeof host !== "string" ||
    !host ||
    typeof port !== "number" ||
    typeof database !== "string" ||
    !database ||
    typeof username !== "string"
  )
    return null;
  return { host, port, database, username };
};

/** `<database> on <host>`: the name PostgreSQL connections were given before
 *  short names (and the label request logs snapshot). The host must be a
 *  dotted hostname or an IP literal, so a name a user typed (`Sales on prod`)
 *  is never mistaken for one. One pattern, so every reader agrees. */
const LEGACY_DB_NAME =
  /^(.+) on ((?:[a-z0-9-]+\.)+[a-z0-9-]+|[0-9a-f]*:[0-9a-f:.]*(?:%[a-z0-9]+)?)$/i;

/** The database and host in a legacy generated name, or null. */
export const parseLegacyDatabaseName = (
  name: unknown,
): { database: string; host: string } | null => {
  if (typeof name !== "string") return null;
  const match = LEGACY_DB_NAME.exec(name);
  return match?.[1] && match[2] ? { database: match[1], host: match[2] } : null;
};

/** The name to show for a connection: its label, except that a database's
 *  generated `<db> on <host>` (connections saved before short names) reads
 *  as just the database. */
export const displayConnectionLabel = (
  label: string | null,
  metadata: unknown,
): string | null => {
  if (!label) return label;
  const legacy = parseLegacyDatabaseName(label);
  return legacy && asRecord(metadata)?.name === label ? legacy.database : label;
};

const IP_LITERAL = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]+)$/i;

/** The server as a person names it: a hostname's first label
 *  (`orders-prod` for `orders-prod.abc123.example.com`), an IP as is, and
 *  the port only when it isn't the default. The full host lives in the URL. */
export const shortDatabaseServer = (
  { host, port }: Pick<DatabaseTarget, "host" | "port">,
  defaultPort = 5432,
): string => {
  const name = IP_LITERAL.test(host) ? host : (host.split(".")[0] ?? host);
  return port === defaultPort ? name : `${name}:${port}`;
};

/** A copyable connection string, never with a password:
 *  `postgresql://user@host:port/database`. */
export const databaseConnectionUrl = ({
  host,
  port,
  database,
  username,
}: DatabaseTarget): string => {
  const h = host.includes(":") ? `[${host}]` : host;
  const user = username ? `${encodeURIComponent(username)}@` : "";
  return `postgresql://${user}${h}:${port}/${encodeURIComponent(database)}`;
};

/**
 * The metadata key a pasted-key connection records its key's public id under
 * (AWS: the access key id, masked). Never the secret, and never the name.
 */
export const KEY_ID_METADATA_KEY = "keyId";

/**
 * The metadata key a pasted-key connection records its key's whole public
 * id under (AWS: the access key id). The connect form's field of the same
 * name starts from it on a reconnect. A public id, never the secret.
 */
export const WHOLE_KEY_ID_METADATA_KEY = "accessKeyId";

/** The whole public id of the key a connection holds, or null for one that
 *  records none (any other app, or a connection saved before it was). */
const wholeKeyId = (metadata: unknown): string | null => {
  const value = asRecord(metadata)?.[WHOLE_KEY_ID_METADATA_KEY];
  return typeof value === "string" && value ? value : null;
};

/** A masked key id as AWS connections kept it: `AKIA...MPLE`. */
const MASKED_KEY_ID = /^[A-Z0-9]{4}\.\.\.[A-Z0-9]{4}$/;

/**
 * Which key a connection holds, from non-secret metadata of any JSON shape,
 * or null for a connection that records none. A connection saved before the
 * key id had its own field kept it as the username.
 */
export const extractKeyId = (metadata: unknown): string | null => {
  const record = asRecord(metadata);
  const keyId = record?.[KEY_ID_METADATA_KEY];
  if (typeof keyId === "string" && keyId) return keyId;
  const legacy = record?.username;
  return typeof legacy === "string" && MASKED_KEY_ID.test(legacy)
    ? legacy
    : null;
};

/** The metadata keys a pasted-key connection records its key's owner under
 *  (AWS: the account id, and the IAM user's name). Not `username`: a label
 *  prefers that to the connection's name. */
export const KEY_ACCOUNT_METADATA_KEY = "accountId";
export const KEY_USER_METADATA_KEY = "iamUser";

/**
 * Whose key a connection holds, from non-secret metadata of any JSON shape.
 * Each is null for a connection that records none, and both for one that
 * records no key id: another app's own `accountId` (a Stripe account, an
 * assumed role's) is not a key's owner.
 */
export const extractKeyOwner = (
  metadata: unknown,
): { account: string | null; user: string | null } => {
  if (extractKeyId(metadata) === null) return { account: null, user: null };
  const record = asRecord(metadata);
  const text = (value: unknown): string | null =>
    typeof value === "string" && value ? value : null;
  return {
    account: text(record?.[KEY_ACCOUNT_METADATA_KEY]),
    user: text(record?.[KEY_USER_METADATA_KEY]),
  };
};

/**
 * The metadata key a connection made in a form records its method under:
 * a pasted key (`api_key`) or account details (`credentials_import`). An app
 * can offer a form beside its sign-in, so the app alone does not say which
 * one a connection used. A sign-in records none.
 */
export const CONNECTED_WITH_METADATA_KEY = "connectedWith";
export const FORM_CONNECT_METHODS = ["api_key", "credentials_import"] as const;
export type FormConnectMethod = (typeof FORM_CONNECT_METHODS)[number];

/** The form a connection was made in, from non-secret metadata of any JSON
 *  shape. Null: a sign-in, or a connection saved before it was recorded. */
export const extractConnectedWith = (
  metadata: unknown,
): FormConnectMethod | null => {
  const value = asRecord(metadata)?.[CONNECTED_WITH_METADATA_KEY];
  return FORM_CONNECT_METHODS.find((method) => method === value) ?? null;
};

/**
 * What a connect form starts from on a reconnect: for each field marked
 * `prefill`, the text the connection's non-secret metadata holds under the
 * field's name. A `secret` field is never read, whatever else it is marked.
 */
export const connectFieldValues = (
  fields: readonly { name: string; prefill?: boolean; secret?: boolean }[],
  metadata: unknown,
): Record<string, string> => {
  const record = asRecord(metadata);
  return Object.fromEntries(
    fields.flatMap((field): [string, string][] => {
      if (!field.prefill || field.secret) return [];
      const value = record?.[field.name];
      return typeof value === "string" && value ? [[field.name, value]] : [];
    }),
  );
};

/**
 * Where an account lives, for an app one person can sign in to in several
 * places with one address: a workspace (Notion, Linear), a HubSpot portal, a
 * Supabase organization, a Stripe account, an AWS role, the tenant host a
 * credential is bound to. An app that records such a place under another key
 * is added here.
 */
const ACCOUNT_PLACE_KEYS = [
  "workspaceId",
  "hubId",
  "organizationId",
  "accountId",
  "roleArn",
  "bound_host",
] as const;

/** The sites one sign-in reaches, for an app that lets the person pick
 *  several (Atlassian). Null when none are recorded. */
const accountSites = (metadata: unknown): string[] | null => {
  const sites = asRecord(metadata)?.siteIds;
  return Array.isArray(sites)
    ? sites.filter((site): site is string => typeof site === "string")
    : null;
};

/** Whether a connection's metadata says where its account lives at all. */
const knowsPlace = (metadata: unknown): boolean =>
  ACCOUNT_PLACE_KEYS.some((key) => asRecord(metadata)?.[key] != null) ||
  accountSites(metadata) !== null;

/**
 * Whether a new connect is for the place a connection holds. A place only
 * one of them knows is not the same: the connection would be replaced on a
 * guess, and a copy is easier to put right than a lost login. A sign-in to
 * several sites must reach every site the connection does.
 *
 * `unknownIsSame`: for a connect whose name already says which connection it
 * is. Only a place both know, and that differs, tells the two apart.
 */
const isSamePlace = (
  held: unknown,
  fresh: unknown,
  { unknownIsSame = false } = {},
): boolean => {
  const [a, b] = [asRecord(held), asRecord(fresh)];
  const text = (value: unknown): string | null =>
    typeof value === "string" || typeof value === "number"
      ? String(value).toLowerCase()
      : null;
  const agree = (one: unknown, other: unknown, same: boolean): boolean =>
    one === null || other === null ? unknownIsSame || one === other : same;
  const [heldSites, freshSites] = [accountSites(held), accountSites(fresh)];
  return (
    ACCOUNT_PLACE_KEYS.every((key) => {
      const [one, other] = [text(a?.[key]), text(b?.[key])];
      return agree(one, other, one === other);
    }) &&
    agree(
      heldSites,
      freshSites,
      (heldSites ?? []).every((site) => freshSites?.includes(site)),
    )
  );
};

/**
 * The connection that holds the account a sign-in was just made with, so a
 * second sign-in updates it instead of adding a copy.
 *
 * What the app called the account decides, not the connection's label: a
 * person can rename a connection, and its account is still the same. The
 * label decides only for a connection that records no account. The same
 * address in two places (two Notion workspaces) is two accounts, and so is
 * one whose place was not recorded (`isSamePlace`). Undefined when the app
 * named no account: nothing is ever replaced on a guess.
 */
export const findSameAccount = <
  T extends { label: string | null; metadata?: unknown },
>(
  existing: readonly T[],
  /** The new account's, with the host it is bound to (`withBoundHost`). */
  metadata: Record<string, unknown> | undefined,
): T | undefined => {
  const wanted = extractLabel(metadata)?.toLowerCase().trim();
  if (!wanted) return undefined;
  return existing.find((conn) => {
    const held = extractLabel(asRecord(conn.metadata) ?? undefined);
    return (
      (held ?? conn.label)?.toLowerCase().trim() === wanted &&
      isSamePlace(conn.metadata, metadata)
    );
  });
};

/**
 * The labels an app's connections have, compared as
 * `findDuplicateConnection` does: letter case and the spaces around one do
 * not count. A name that is free here is never taken for one that is there.
 */
export const labelsHeld = (
  existing: readonly { label: string | null }[],
): Pick<ReadonlySet<string>, "has"> => {
  const held = new Set(
    existing.map((conn) => conn.label?.toLowerCase().trim() ?? ""),
  );
  return { has: (label) => held.has(label.toLowerCase().trim()) };
};

/**
 * The label for a new account whose own name another account of the app
 * has: one person's address in a second workspace. It says the place, so a
 * person and an agent can tell the two apart (`sam@acme.com (Acme)`), else
 * a number (`AWS 2`). Undefined when the name is free.
 */
export const newAccountLabel = (
  existing: readonly { label: string | null }[],
  metadata: Record<string, unknown> | undefined,
  /** What the account goes by, when that is not its own name. */
  name: string | null = extractLabel(metadata),
): string | undefined => {
  const taken = labelsHeld(existing);
  if (!name || !taken.has(name)) return undefined;
  return firstFreeName(nameInPlace(name, placeName(metadata)), taken);
};

/**
 * The label a connect form's account goes by, among the app's `existing`
 * ones: what the person typed, else what the app calls the account. Null
 * when neither says.
 *
 * `another`: the person adds one more. A typed name, or the app's own on a
 * key that names no account, does not say which account it is. A taken one
 * gets a number, so the connection that has it is never replaced. A name the
 * app gave does say: it is that account again, unless its place is another.
 */
export const formAccountLabel = (
  existing: readonly { label: string | null }[],
  {
    typed,
    metadata,
    appName,
    another,
  }: {
    typed: string | undefined;
    metadata: Record<string, unknown> | undefined;
    appName: string;
    another: boolean;
  },
): string | null => {
  const account = extractLabel(metadata);
  const label = typed || account;
  return another && (typed || !account || account === appName)
    ? firstFreeName(label || appName, labelsHeld(existing))
    : label;
};

/** Two targets are the same database login: same server, database and user. */
const sameDatabaseTarget = (a: DatabaseTarget, b: DatabaseTarget): boolean =>
  a.host.toLowerCase() === b.host.toLowerCase() &&
  a.port === b.port &&
  a.database === b.database &&
  a.username === b.username;

/**
 * The existing connection a new connect should update instead of adding a
 * second one. A database is the same connection when it is the same login
 * (server, database, user): its short name alone (`app`) is shared across
 * servers, and matching by name would overwrite another server's connection.
 * A connection that records which key it holds is the same connection when
 * it is the same key: its name is its app's, shared by every key of the app.
 * Two whole key ids decide that. A masked one, which two keys can share,
 * decides only for a connection saved before the whole id was recorded.
 * Anything else matches by label, unless the two are in different places,
 * else the provider's only account.
 */
export const findDuplicateConnection = <
  T extends { label: string | null; metadata: unknown },
>(
  existing: T[],
  effectiveLabel: string | null,
  metadata: Record<string, unknown> | undefined,
  /** The person adds one more, so nothing is replaced on a guess. */
  another = false,
): T | undefined => {
  const target = extractDatabaseTarget(metadata);
  if (target) {
    return existing.find((conn) => {
      const other = extractDatabaseTarget(conn.metadata);
      return other !== null && sameDatabaseTarget(other, target);
    });
  }
  const keyId = asRecord(metadata)?.[KEY_ID_METADATA_KEY];
  if (typeof keyId === "string" && keyId) {
    const whole = wholeKeyId(metadata);
    return existing.find((conn) => {
      const other = wholeKeyId(conn.metadata);
      return whole && other
        ? other === whole
        : extractKeyId(conn.metadata) === keyId;
    });
  }
  if (!effectiveLabel) return existing[0];
  const plain = (label: string | null) => label?.toLowerCase().trim() ?? "";
  // A name the person typed, and that is free, is a new connection's.
  const isFreeName =
    plain(effectiveLabel) !== plain(extractLabel(metadata)) &&
    !labelsHeld(existing).has(effectiveLabel);
  return (
    existing.find(
      (conn) =>
        plain(conn.label) === plain(effectiveLabel) &&
        isSamePlace(conn.metadata, metadata, { unknownIsSame: !another }),
    ) ??
    // A later account of a name was given its place, or a number, as well
    // (`newAccountLabel`): the place both know says it is that one.
    existing.find(
      (conn) =>
        !isFreeName &&
        knowsPlace(conn.metadata) &&
        isSamePlace(conn.metadata, metadata) &&
        isNumbered(
          plain(conn.label),
          plain(nameInPlace(effectiveLabel, placeName(conn.metadata))),
        ),
    )
  );
};

/**
 * `findDuplicateConnection`, for a caller that can look at what a
 * connection holds. A connection saved before the whole key id was recorded
 * is matched by its masked one, which another key can share. Such a match
 * counts only once `holdsSameKey` says the connection holds this very key:
 * else the next match is tried, and with none the key is a new connection.
 * It is never taken on the masked id alone, because a match is replaced.
 */
export const findConfirmedDuplicateConnection = async <
  T extends { label: string | null; metadata: unknown },
>(
  existing: T[],
  effectiveLabel: string | null,
  metadata: Record<string, unknown> | undefined,
  holdsSameKey: (connection: T, wholeKeyId: string) => Promise<boolean>,
  another = false,
): Promise<T | undefined> => {
  const whole = wholeKeyId(metadata);
  let pool = existing;
  for (;;) {
    const candidate = findDuplicateConnection(
      pool,
      effectiveLabel,
      metadata,
      another,
    );
    // No match, a connect that names no key, or two whole ids that agreed.
    if (!candidate || whole === null || extractKeyId(metadata) === null)
      return candidate;
    if (wholeKeyId(candidate.metadata) !== null) return candidate;
    if (await holdsSameKey(candidate, whole)) return candidate;
    pool = pool.filter((connection) => connection !== candidate);
  }
};

/**
 * Where a connect form's account goes among the app's `existing` ones: the
 * connection it updates (`duplicate`), or with none, the `label` of a new
 * one, which no other has. The vault's connect and the organization's both
 * settle it here.
 */
export const settleFormAccount = async <
  T extends { label: string | null; metadata: unknown },
>(
  existing: T[],
  {
    holdsSameKey,
    ...account
  }: Parameters<typeof formAccountLabel>[1] & {
    /** Whether a connection holds this very key (`connectionHoldsKeyId`). */
    holdsSameKey: (connection: T, wholeKeyId: string) => Promise<boolean>;
  },
): Promise<{ duplicate: T | undefined; label: string | undefined }> => {
  const label = formAccountLabel(existing, account);
  return {
    duplicate: await findConfirmedDuplicateConnection(
      existing,
      label,
      account.metadata,
      holdsSameKey,
      account.another,
    ),
    label:
      newAccountLabel(existing, account.metadata, label) ?? label ?? undefined,
  };
};

/**
 * Whether a database connection's stored role logs in with superuser powers
 * (a superuser, or a role that can reach the server's own files and
 * programs), as the gateway's database front door last saw it at a session
 * start (`metadata.superuser`). Such a role can reach past the statement
 * checks OneCLI applies, so the dashboard warns about it.
 */
export const connectsAsSuperuser = (metadata: unknown): boolean =>
  asRecord(metadata)?.superuser === true;

/**
 * Host-bound providers: their credential is injected ONLY on one stored
 * tenant host, read by the gateway from this credential field (the gateway
 * rule's `credential_host_field`, `apps/gateway/crates/apps/src/lib.rs`), and
 * only when that host sits in `zone`. `connection-display.parity.test.ts`
 * pins the two tables together.
 */
export const HOST_BOUND_PROVIDERS: Readonly<
  Record<string, { credentialField: string; zone: string }>
> = {
  salesforce: { credentialField: "instance_host", zone: ".my.salesforce.com" },
  snowflake: { credentialField: "host", zone: ".snowflakecomputing.com" },
  "jfrog-artifactory": { credentialField: "subdomain", zone: ".jfrog.io" },
  zendesk: { credentialField: "instance_host", zone: ".zendesk.com" },
};

/**
 * The non-secret metadata key every host-bound connection records its bound
 * host under (the gateway's `BOUND_HOST_METADATA_KEY`), whatever credential
 * field the provider's gate reads. One key, so the dashboard, the agent's
 * instructions and the gateway's wrong-host answer read the same value.
 */
export const BOUND_HOST_METADATA_KEY = "bound_host";

/** A pasted host / URL reduced to a bare lowercase host (no scheme, path, port). */
const normalizeHost = (raw: string): string => {
  let h = raw.trim().toLowerCase();
  const schemeIdx = h.indexOf("://");
  if (schemeIdx >= 0) h = h.slice(schemeIdx + 3);
  for (const sep of ["/", ":"]) {
    const idx = h.indexOf(sep);
    if (idx >= 0) h = h.slice(0, idx);
  }
  return h;
};

/**
 * The bound host for a new/updated connection of `provider`, derived from
 * the credential field the gateway gates injection on — so what the agent is
 * told is exactly where the token works. `null` for every other provider, or
 * when the stored value is not a bare hostname inside the provider's zone
 * (it is spliced into the agent's instructions as `https://<host>`).
 */
export const deriveBoundHost = (
  provider: string,
  credentials: Record<string, unknown>,
): string | null => {
  const spec = HOST_BOUND_PROVIDERS[provider];
  const raw = spec ? credentials[spec.credentialField] : undefined;
  if (!spec || typeof raw !== "string") return null;
  const host = normalizeHost(raw);
  return isBoundHostIn(host, spec.zone) ? host : null;
};

/**
 * An account's metadata as a connection stores it: the caller's, with
 * `bound_host` set ONLY from the credential field the gateway gates injection
 * on (never taken from the caller: a supplied key is dropped). The one place
 * that sets the key, so every connect path (OAuth callback, API key,
 * credentials import) records and compares it the same way, and no
 * provider's own metadata can steer an agent elsewhere.
 */
export const withBoundHost = (
  provider: string,
  credentials: Record<string, unknown>,
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  const boundHost = deriveBoundHost(provider, credentials);
  if (!metadata && !boundHost) return undefined;
  const rest = Object.fromEntries(
    Object.entries(metadata ?? {}).filter(
      ([key]) => key !== BOUND_HOST_METADATA_KEY,
    ),
  );
  return boundHost ? { ...rest, [BOUND_HOST_METADATA_KEY]: boundHost } : rest;
};

const isBoundHostIn = (host: string, zone: string): boolean =>
  isBareHostname(host) && host.endsWith(zone) && host.length > zone.length;

/**
 * The tenant host a connection is bound to (a Salesforce org's My Domain, a
 * Snowflake account host, a JFrog instance), from non-secret metadata of any
 * JSON shape. Shown next to the account so a user can tell which tenant the
 * credential belongs to, and stated to the agent so it calls the right host.
 * Only a bare hostname is accepted: the value is rendered as `https://<host>`.
 */
export const extractBoundHost = (metadata: unknown): string | null => {
  const raw = asRecord(metadata)?.[BOUND_HOST_METADATA_KEY];
  if (typeof raw !== "string") return null;
  const host = raw.trim().toLowerCase();
  return isBareHostname(host) ? host : null;
};
