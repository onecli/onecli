import { randomBytes, randomUUID } from "node:crypto";
import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { getApp, getApps } from "../apps/registry";
import {
  credentialHashCandidates,
  encodeSecret,
  hashCredential,
  makeCredential,
  matchCredential,
  NO_ROW_HASH,
} from "../lib/credentials";
import { liveAuthKeyWhere } from "../lib/auth-key-life";
import { firstUntakenName } from "../lib/free-name";
import { logger } from "../lib/logger";
import { hostMatches } from "../lib/path-match";
import type { SessionUserContext } from "../middleware/auth/session";
import {
  isSignupPlaceholder,
  signupPlaceholder,
} from "../lib/signup-placeholder";
import {
  formatUserCode,
  normalizeUserCode,
  userCodeFrom,
} from "../lib/user-code";
import { canUseVault } from "../providers/access-check";
import type { AuthContext } from "../providers/types";
import { getProductEvents } from "../providers/hooks/product-events";
import { deleteAccount } from "./account-deletion-service";
import { sendClaimMail } from "./agent-signup-email";
import {
  lockCodeTries,
  recordWrongSignupCode,
  takeMailSlot,
  takeSignupSlot,
} from "./agent-signup-throttle";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  withAuditTx,
  writeAuditRowOrThrow,
  writeSystemAuditRowOrThrow,
} from "./audit-service";
import type { AuditSource } from "./audit-service";
import { claimAuthKeyInTx, createAuthKeyInTx } from "./auth-key-service";
import { claimDeviceKeyInTx, signInDeviceInTx } from "./device-service";
import { isEmailConfigured } from "./email-service";
import { ServiceError } from "./errors";
import { deviceRights, identityOwnerOf } from "./identity-auth";
import type { IdentityPrincipal } from "./identity-auth";
import {
  IDENTITY_KINDS,
  createMachineInTx,
  freeMachineNameInTx,
} from "./identity-service";
import type { IdentityKind } from "./identity-service";
import { markOnboardingCompleteForUser } from "./onboarding-service";
import {
  createOrgWithDefaultWorkspace,
  seedNewOrganization,
} from "./organization-service";
import { readUsableServices } from "./service-service";
import { NO_SIGNUP_MESSAGE } from "./signup-key";
import type { ServicePosition, ServiceView } from "./service-service";
import {
  cannotManageVault,
  manageableVaults,
} from "./workspace-management-guard";
import {
  MAX_WORKSPACE_NAME_LEN,
  createWorkspaceInTx,
} from "./workspace-service";

/**
 * An agent's sign-up: an agent with no account and no person at hand makes
 * an unclaimed account, and a person claims it later.
 *
 * The agent says whose computer it runs on (`computer`). Its person's: it
 * becomes a device of theirs, as `onecli login` makes, with a device key.
 * Its own (a chat agent's machine, a server): it becomes a machine on one
 * vault, with an auth key that has no end while it is used.
 *
 * The sign-up makes what a person's first sign-in makes (an organization,
 * a vault, the Test key), owned by a placeholder person nobody can sign in
 * as, and the identity the agent said: a device of that placeholder, or a
 * machine on the vault. Its key only starts agent sessions. The
 * organization is marked unclaimed, and the gateway sends nothing for it
 * but the calls that carry one of its own services. So before the claim
 * the agent holds a key that manages nothing, in an account that holds no
 * key of anyone's and reaches one host.
 *
 * The claim is the approval `onecli login` has, with a link that lasts 7
 * days. A signed-in person confirms in their browser what the agent
 * becomes in their own organization: their device, or a machine on a vault
 * they manage. The agent's key is moved onto it. A person who picks the
 * other kind than the agent said gets that kind made, with a key of its
 * own family whose token nobody holds yet. The agent's key then fetches it
 * once (`replaceSignupKey`) and stops. Nothing of the unclaimed account is
 * handed over. It is deleted.
 *
 * What keeps it safe:
 *
 * - The claim gives an agent nothing that approving `onecli login`, or a
 *   person making a machine and its key, would not. Only a signed-in
 *   person claims: no key reaches the claim. A machine goes only on a
 *   vault the person manages.
 * - Neither the claim link's token nor the code is stored: the row holds a
 *   keyed hash of each. The agent's key is stored as any key is, by its
 *   hash, on its own row and on the sign-up's. The sign-up's copy lets the
 *   key fetch its replacement after its own row went with the unclaimed
 *   account, and nothing else.
 * - A sign-up bound to an address is claimed only by a person signed in
 *   with it, whose sign-in proved the address is theirs (`provesEmail`):
 *   one that merely carries the address claims nothing by it. The
 *   sign-up's row does not hold the address: a keyed hash to compare, and
 *   a masked form to show. The binding is on top of the link's secret, and
 *   never in place of it.
 * - The mailed link carries no secret. A person who comes by it types the
 *   code only their agent shows, and wrong codes are counted per person.
 * - Sign-ups are counted per client address, and live unclaimed accounts
 *   in all.
 * - The account's key and its sessions end with its week, by their own end
 *   dates. Nothing of it works after that, whether or not the clean-up has
 *   deleted it yet.
 *
 * Nothing here logs a key, a claim token, a code or an address. A sign-up
 * is logged by its id. One place does hold an address: the mail sender
 * (`email-service.ts`) logs and records the address of a claim mail it
 * sent, as it does for every mail, and its bounce list is what stops a
 * second mail to an address that takes none.
 */

const log = logger.child({ component: "agent-signup" });

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long an unclaimed account lives, and its claim link with it. */
export const SIGNUP_CLAIM_MS = 7 * DAY_MS;

/**
 * How long a claimed sign-up's row is kept: it holds what the agent asked
 * for, which the vault shows until it is connected or cleared.
 */
export const SIGNUP_KEPT_MS = 30 * DAY_MS;

/**
 * Live unclaimed accounts, all together. Each is one small organization,
 * so the number is a guard against a flood that came from many addresses,
 * not a quota: reaching it is logged as an error for a person to look at.
 * It is read before the account is made, under no lock, so sign-ups that
 * arrive together can pass it by as many as are in flight at that moment,
 * once. A lock around the count and the account would hold a database
 * connection for every sign-up that waits, which is what a flood is.
 */
export const MAX_UNCLAIMED_ACCOUNTS = 5000;

/** What a refused sign-up at the ceiling is told to wait. */
const CEILING_RETRY_SECONDS = 60 * 60;

export const CLAIM_TOKEN_PREFIX = "oc_claim_";

/** The audit row's `systemActor` for a sign-up nobody has claimed. */
export const SIGNUP_SYSTEM_ACTOR = "agent-signup";

const STATUS = { unclaimed: "unclaimed", claimed: "claimed" } as const;

/** The services read at a time to say which asked ones a vault has. */
const VAULT_SERVICES_PAGE = 500;

/**
 * The most asked services a vault's list shows, and the claimed sign-ups
 * read at a time to fill it.
 */
const REQUESTED_SHOWN = 100;
const REQUESTED_ROWS_PAGE = 50;

// ─── What an agent asks for ───────────────────────────────────────────────────

/** A service an agent asked for: a catalogue app's id, or a bare host. */
export interface AskedService {
  name: string;
  kind: "app" | "host";
}

/** An asked service, what a person calls it, and whether the vault has it now. */
export interface AskedServiceState extends AskedService {
  label: string;
  state: "asked" | "connected";
}

/** A name that is neither an app nor a host, with the app ids close to it. */
export interface UnknownService {
  name: string;
  closest: string[];
}

/**
 * A host name and nothing else: labels of letters, digits and `-`, joined
 * by dots, with an optional port. The same rule as the dashboard's short
 * link (`vault-link.ts`), which opens the key form for it. The first group
 * is the host without the port.
 */
const BARE_HOST =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::\d{1,5})?$/;

/**
 * The asked service a lower-case name stands for: a catalogue app by its
 * id, or a host. Null for a name that is neither. A host is kept as the
 * gateway matches one, without its port: a key is sent to its host on
 * every port, so a host asked with one is the same service, and reads as
 * connected once a service serves that host.
 */
export const askedServiceOf = (name: string): AskedService | null => {
  if (getApp(name)) return { name, kind: "app" };
  const host = BARE_HOST.exec(name)?.[1];
  return host ? { name: host, kind: "host" } : null;
};

/** Stored names as asked services. One that is neither now is left out. */
const askedOf = (names: readonly string[]): AskedService[] =>
  names.flatMap((name) => askedServiceOf(name) ?? []);

const lettersOf = (text: string): string =>
  text.toLowerCase().replace(/[^a-z0-9]/g, "");

/** How many single-letter edits turn `a` into `b`. */
const editDistance = (a: string, b: string): number => {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[b.length] ?? 0;
};

/**
 * How close an asked name is to an app, lower is closer, `null` for not
 * close. 0: it is the app's id or its name but for case and punctuation
 * ("Google Calendar"). 1: one starts with the other. 2: one holds the
 * other. 3: a typo away.
 */
const closeness = (asked: string, id: string, name: string): number | null => {
  if (asked === id || asked === name) return 0;
  if (id.startsWith(asked) || asked.startsWith(id)) return 1;
  if (id.includes(asked) || name.includes(asked)) return 2;
  // Two edits cannot close a gap of three letters: a long name that is no
  // app costs no table here.
  if (Math.abs(asked.length - id.length) > 2) return null;
  return editDistance(asked, id) <= 2 ? 3 : null;
};

/** Up to 3 app ids close to a name that is no app. */
const closestApps = (name: string): string[] => {
  const asked = lettersOf(name);
  if (asked.length < 2) return [];
  return getApps()
    .flatMap((app) => {
      const rank = closeness(asked, lettersOf(app.id), lettersOf(app.name));
      return rank === null ? [] : [{ id: app.id, rank }];
    })
    .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))
    .slice(0, 3)
    .map((app) => app.id);
};

/**
 * What an agent asked for, sorted into what is kept (app ids and hosts,
 * lower case, a host without its port, each once) and what is not (with
 * the closest app ids). An unknown name never fails a sign-up: an agent
 * with no account cannot read the catalogue.
 */
const sortAsked = (
  names: readonly string[],
): { kept: string[]; unknown: UnknownService[] } => {
  const kept = new Set<string>();
  const unknown = new Map<string, UnknownService>();
  for (const given of names) {
    const name = given.toLowerCase();
    const asked = askedServiceOf(name);
    if (asked) kept.add(asked.name);
    else unknown.set(name, { name: given, closest: closestApps(given) });
  }
  return { kept: [...kept], unknown: [...unknown.values()] };
};

/** What of a service answers an asked name. */
type UsableService = Pick<ServiceView, "app" | "hosts">;

/**
 * The services a vault's agent sessions can use now, as a walk over them.
 * They are read a page at a time, only as far as a walk goes, and each
 * page once: a later walk starts with what an earlier one read. One walk
 * at a time.
 */
const usableServicesOf = (vault: { organizationId: string; id: string }) => {
  const read: UsableService[] = [];
  let after: ServicePosition | null = null;
  let more = true;
  return async function* (): AsyncGenerator<UsableService> {
    yield* read;
    while (more) {
      const page = await readUsableServices(vault.organizationId, vault.id, {
        after,
        take: VAULT_SERVICES_PAGE,
      });
      const usable = page.flatMap(({ view }) =>
        view.state === "ready" && view.enabled
          ? [{ app: view.app, hosts: view.hosts }]
          : [],
      );
      read.push(...usable);
      const last = page.at(-1);
      more = last !== undefined && page.length === VAULT_SERVICES_PAGE;
      if (last) after = { createdAt: last.view.createdAt, id: last.view.id };
      yield* usable;
    }
  };
};

/**
 * Each asked service with whether the vault's agent sessions can use it
 * now: an app the vault has connected, or a host one of its services sends
 * a key to. The vault's services are walked until each asked one is found
 * or there are no more: a service is never read as missing because the
 * vault holds many.
 */
const askedStatesIn = async (
  services: ReturnType<typeof usableServicesOf>,
  asked: readonly AskedService[],
): Promise<AskedServiceState[]> => {
  const waiting = new Set(asked);
  // Nothing asked reads nothing of the vault.
  if (waiting.size > 0) {
    for await (const usable of services()) {
      for (const service of waiting) {
        const has =
          service.kind === "app"
            ? usable.app === service.name
            : usable.hosts.some((pattern) =>
                hostMatches(service.name, pattern),
              );
        if (has) waiting.delete(service);
      }
      if (waiting.size === 0) break;
    }
  }
  return asked.map((service) => ({
    ...service,
    label: labelOf(service),
    state: waiting.has(service) ? "asked" : "connected",
  }));
};

/** Asked services with nothing read of a vault: none is connected. */
const notConnected = (asked: readonly AskedService[]): AskedServiceState[] =>
  asked.map((service) => ({
    ...service,
    label: labelOf(service),
    state: "asked",
  }));

/** What a person calls an asked service: the app's name, or the host. */
const labelOf = (service: AskedService): string =>
  (service.kind === "app" ? getApp(service.name)?.name : null) ?? service.name;

// ─── Hashes, the link and the masked address ─────────────────────────────────

/** Labels of their own, so no hash here is ever another secret's. */
const codeLabel = (code: string): string => `signup-code:${code}`;
const emailLabel = (email: string): string => `signup-email:${email}`;

/** `g***@example.com`: enough to recognise an address, not to learn it. */
const maskEmail = (email: string): string => {
  const at = email.lastIndexOf("@");
  return at < 1 ? "***" : `${email[0] ?? ""}***${email.slice(at)}`;
};

/** A bound address, as it is kept: never the address. */
const boundTo = (email: string) => ({
  emailHash: hashCredential(emailLabel(email)),
  emailMasked: maskEmail(email),
});

/** Whether a signed-in person's address is the one a sign-up is bound to. */
const isBoundTo = (emailHash: string, userEmail: string): boolean =>
  matchCredential(emailLabel(userEmail.toLowerCase()), emailHash) !== null;

// ─── Reading a sign-up ────────────────────────────────────────────────────────

const signupSelect = {
  id: true,
  claimTokenHash: true,
  codeHash: true,
  computer: true,
  keyTokenId: true,
  organizationId: true,
  placeholderUserId: true,
  name: true,
  kind: true,
  useOnly: true,
  services: true,
  emailHash: true,
  emailMasked: true,
  status: true,
  openedAt: true,
  claimedAt: true,
  claimedByUserId: true,
  claimedOrganizationId: true,
  claimedVaultId: true,
  claimedAs: true,
  replaceKeyId: true,
  expiresAt: true,
  createdAt: true,
} satisfies Prisma.SignupSelect;

type SignupRow = Prisma.SignupGetPayload<{ select: typeof signupSelect }>;

const isUnclaimed = (row: SignupRow): boolean =>
  row.status === STATUS.unclaimed;

/** Unclaimed, and its week not over. */
const isLive = (row: SignupRow, now: Date): boolean =>
  isUnclaimed(row) && row.expiresAt.getTime() > now.getTime();

/** Who claimed, masked. `null`: nobody, or their account is gone. */
const claimedByOf = async (row: SignupRow): Promise<string | null> => {
  if (!row.claimedByUserId) return null;
  const person = await db.user.findUnique({
    where: { id: row.claimedByUserId },
    select: { email: true },
  });
  return person ? maskEmail(person.email) : null;
};

/** Whose computer the agent said it runs on. */
export const SIGNUP_COMPUTERS = ["person", "agent"] as const;
export type SignupComputer = (typeof SIGNUP_COMPUTERS)[number];

/** What the agent's key is on for a computer: its person's is their device. */
const identityKindFor = (computer: SignupComputer): IdentityKind =>
  computer === "agent" ? "machine" : "device";

/** The stored word, as its type. Every row was written with one of the two. */
const computerOf = (stored: string): SignupComputer =>
  stored === "agent" ? "agent" : "person";

const claimedAsOf = (stored: string | null): IdentityKind | null =>
  IDENTITY_KINDS.find((kind) => kind === stored) ?? null;

/** What a sign-up's key is on now, by name. */
export interface SignupIdentity {
  id: string;
  kind: IdentityKind;
  name: string;
}

/** The sign-up as its own key reads it. Never a secret. */
export interface SignupView {
  id: string;
  status: "unclaimed" | "claimed";
  computer: SignupComputer;
  /** What the claim made of the agent. `null` before the claim. */
  claimedAs: IdentityKind | null;
  /**
   * The person picked the other kind than the agent's key: the key must
   * fetch its replacement (`replaceSignupKey`), and does nothing else.
   */
  replaceKey: boolean;
  /** When the unclaimed account ends. `null` once claimed. */
  expiresAt: Date | null;
  openedAt: Date | null;
  claimedAt: Date | null;
  claimedBy: string | null;
  manages: boolean;
  organizationId: string;
  vaultId: string;
  identity: SignupIdentity;
  email: string | null;
  services: AskedServiceState[];
}

/** What the claim page shows of a sign-up. Never a token. */
export interface SignupClaimView {
  id: string;
  status: "unclaimed" | "claimed";
  computer: SignupComputer;
  name: string | null;
  kind: string | null;
  useOnly: boolean;
  createdAt: Date;
  expiresAt: Date | null;
  code: string;
  email: string | null;
  services: AskedService[];
  claimedAt: Date | null;
  claimedBy: string | null;
}

const noSignup = () => new ServiceError("NOT_FOUND", NO_SIGNUP_MESSAGE);

/**
 * Who calls a route for a sign-up's own key (`signupKey`): the sign-up,
 * and the key's identity while the key has a row of its own. `identity` is
 * null for a key that only waits for its replacement: its row went with
 * the unclaimed account.
 */
export interface SignupCaller {
  signupId: string;
  identity: Pick<IdentityPrincipal, "identityId" | "authKeyId"> | null;
}

const signupRow = async (id: string): Promise<SignupRow> => {
  const row = await db.signup.findUnique({
    where: { id },
    select: signupSelect,
  });
  if (!row) throw noSignup();
  return row;
};

/** Where a sign-up's key works: the unclaimed account, then the claimer's. */
const keyOrganizationOf = (row: SignupRow): string | null =>
  isUnclaimed(row) ? row.organizationId : row.claimedOrganizationId;

/**
 * The key a sign-up's agent holds, or the one it will hold once it has
 * fetched its replacement, with the identity it is on.
 */
const agentKeyOf = (row: SignupRow) =>
  db.identityAuthKey.findUnique({
    where: row.replaceKeyId
      ? { id: row.replaceKeyId }
      : { tokenId: row.keyTokenId },
    select: {
      organizationId: true,
      permissions: true,
      identity: {
        select: { id: true, name: true, vaultId: true, userId: true },
      },
    },
  });

type AgentKey = NonNullable<Awaited<ReturnType<typeof agentKeyOf>>>;

/**
 * A sign-up as its key reads it. The key was checked before the row is
 * read, so a claim can land in between: the row reads unclaimed, and the
 * key is in the claimer's organization by now. The row is then read once
 * more, so an answer never names both accounts.
 */
const viewOf = async (id: string): Promise<SignupView> => {
  for (let read = 0; read < 2; read += 1) {
    const row = await signupRow(id);
    const key = await agentKeyOf(row);
    if (key && key.organizationId === keyOrganizationOf(row)) {
      return toView(row, key);
    }
  }
  throw noSignup();
};

const toView = async (row: SignupRow, key: AgentKey): Promise<SignupView> => {
  const owner = identityOwnerOf(key.identity);
  if (!owner) throw noSignup();
  const asked = askedOf(row.services);
  const shared = {
    id: row.id,
    computer: computerOf(row.computer),
    claimedAs: claimedAsOf(row.claimedAs),
    replaceKey: row.replaceKeyId !== null,
    openedAt: row.openedAt,
    manages: deviceRights(key.permissions).includes("manage"),
    organizationId: key.organizationId,
    identity: {
      id: key.identity.id,
      kind: owner.kind,
      name: key.identity.name,
    },
  };
  if (isUnclaimed(row)) {
    // An unclaimed account has the one vault its sign-up made.
    const vault = await db.workspace.findFirst({
      where: { organizationId: key.organizationId },
      select: { id: true },
    });
    if (!vault) throw noSignup();
    return {
      ...shared,
      status: STATUS.unclaimed,
      expiresAt: row.expiresAt,
      claimedAt: null,
      claimedBy: null,
      vaultId: vault.id,
      email: row.emailMasked,
      // Nothing is connected before a person does it: no read is needed.
      services: notConnected(asked),
    };
  }
  if (!row.claimedVaultId) throw noSignup();
  const vault = { organizationId: key.organizationId, id: row.claimedVaultId };
  const [claimedBy, canUse] = await Promise.all([
    claimedByOf(row),
    owner.kind === "machine"
      ? owner.vaultId === vault.id
      : canUseVault(owner.userId, vault),
  ]);
  return {
    ...shared,
    status: STATUS.claimed,
    expiresAt: null,
    claimedAt: row.claimedAt,
    claimedBy,
    vaultId: vault.id,
    email: null,
    // A vault's services are read only for an identity that can use it.
    // One taken out of the vault since the claim is told nothing of it:
    // each asked service reads as not connected.
    services: canUse
      ? await askedStatesIn(usableServicesOf(vault), asked)
      : notConnected(asked),
  };
};

const toClaimView = async (
  row: SignupRow,
  code: string,
): Promise<SignupClaimView> => ({
  id: row.id,
  status: isUnclaimed(row) ? STATUS.unclaimed : STATUS.claimed,
  computer: computerOf(row.computer),
  name: row.name,
  kind: row.kind,
  useOnly: row.useOnly,
  createdAt: row.createdAt,
  expiresAt: isUnclaimed(row) ? row.expiresAt : null,
  code: formatUserCode(code),
  email: row.emailMasked,
  services: askedOf(row.services),
  claimedAt: row.claimedAt,
  claimedBy: await claimedByOf(row),
});

/** `GET /v2/signups/me`. */
export const getSignup = (caller: SignupCaller): Promise<SignupView> =>
  viewOf(caller.signupId);

// ─── The claim mail ───────────────────────────────────────────────────────────

/** `none`: no address was given. `not_sent`: no mail went out. */
export type MailResult = "sent" | "not_sent" | "none";

/**
 * Mails the person their link, inside the limits. The address goes to the
 * mail sender and stays nowhere in the sign-up: its row holds a hash and a
 * masked form. A mail that could not be sent never fails the call that
 * asked for it.
 */
const mailClaimLink = async (
  email: string,
  address: string,
  now: Date,
): Promise<MailResult> => {
  // A server with no mail provider sends none, and takes no slot for it.
  if (!isEmailConfigured()) return "not_sent";
  try {
    const allowed = await db.$transaction((tx) =>
      takeMailSlot(
        tx,
        { address, emailHash: hashCredential(emailLabel(email)) },
        now,
      ),
    );
    if (!allowed) return "not_sent";
    return (await sendClaimMail(email)) ? "sent" : "not_sent";
  } catch (err) {
    log.warn({ err }, "the claim mail could not be sent");
    return "not_sent";
  }
};

// ─── Starting a sign-up ───────────────────────────────────────────────────────

export interface StartSignupInput {
  /** Whose computer the agent runs on: what its key is made on. */
  computer: SignupComputer;
  /** What the agent calls its machine. A label for its identity. */
  name?: string;
  /** Which agent this is, as it says itself. It never decides access. */
  kind?: string;
  services?: readonly string[];
  /** Its person's address, lower case. */
  email?: string;
  /** Only for the person's computer: a machine never manages. */
  useOnly?: boolean;
  /** The caller's address, for the limits. */
  address: string;
}

/** What the agent gets back. The key and the token exist only here. */
export interface StartedSignup {
  signup: SignupView;
  /** `oc_device_...` for the person's computer, `oc_auth_...` for its own. */
  key: string;
  claimToken: string;
  code: string;
  unknownServices: UnknownService[];
  mail: MailResult;
}

export type StartSignupResult =
  | { kind: "started"; started: StartedSignup }
  | { kind: "rate_limited"; retryAfterSeconds: number; ceiling: boolean }
  /** The account could not be set up. Nothing of it is left. */
  | { kind: "unavailable" };

/** The label of the key a sign-up makes on a machine. */
const SIGNUP_KEY_NAME = "onecli signup";

/** What a machine is called when the agent named none. */
const DEFAULT_MACHINE_NAME = "Agent";

/** A key the sign-up made for its agent, and what it is on. */
interface AgentKeyMade {
  identity: SignupIdentity;
  keyId: string;
  token: string;
  tokenId: string;
}

/** A key's columns on the sign-up's row: its token's id and its hash. */
const keyColumns = (made: { token: string; tokenId: string }) => ({
  keyTokenId: made.tokenId,
  keySecretHash: hashCredential(made.token),
});

/**
 * The agent's key in the unclaimed account, on what its computer says: a
 * device of the placeholder, or a machine on the account's vault. Either
 * key only starts agent sessions, and ends with the account. The claim
 * moves it, and gives it the end of its kind.
 */
const makeAgentKeyInTx = async (
  tx: Prisma.TransactionClient,
  input: StartSignupInput,
  account: { organizationId: string; vaultId: string },
  placeholderUserId: string,
  expiresAt: Date,
  now: Date,
): Promise<AgentKeyMade> => {
  if (input.computer === "person") {
    const { device, key, token, tokenId } = await signInDeviceInTx(
      tx,
      {
        organizationId: account.organizationId,
        userId: placeholderUserId,
        deviceId: null,
        deviceName: input.name ?? null,
        agentKind: input.kind ?? null,
        // Before the claim the key only starts agent sessions, whatever
        // the agent asked to have after it.
        useOnly: true,
        keyExpiresAt: expiresAt,
      },
      now,
    );
    return {
      identity: { id: device.id, kind: "device", name: device.name },
      keyId: key.id,
      token,
      tokenId,
    };
  }
  const machine = await createMachineInTx(tx, {
    organizationId: account.organizationId,
    vaultId: account.vaultId,
    name: input.name ?? DEFAULT_MACHINE_NAME,
    description: null,
    createdByUserId: placeholderUserId,
    createdByKeyId: null,
  });
  const { key, token, tokenId } = await createAuthKeyInTx(tx, {
    machine: { id: machine.id, organizationId: account.organizationId },
    name: SIGNUP_KEY_NAME,
    expiresAt,
    createdByUserId: placeholderUserId,
    createdByKeyId: null,
  });
  return {
    identity: { id: machine.id, kind: "machine", name: machine.name },
    keyId: key.id,
    token,
    tokenId,
  };
};

/**
 * Deletes an unclaimed account: the organization with its vault, sessions
 * and device, and its placeholder person, by the deletion every account
 * has. Only ever a placeholder and an organization that carries the
 * unclaimed mark. A row that names anything else is a fault: it throws, so
 * nothing is deleted and the row stays as the record of it.
 */
const deleteUnclaimedAccount = async (account: {
  organizationId: string | null;
  placeholderUserId: string | null;
}): Promise<void> => {
  const { organizationId, placeholderUserId } = account;
  if (!organizationId || !placeholderUserId) return;
  const [person, organization] = await Promise.all([
    db.user.findUnique({
      where: { id: placeholderUserId },
      select: { email: true, externalAuthId: true },
    }),
    db.organization.findUnique({
      where: { id: organizationId },
      select: { unclaimedUntil: true },
    }),
  ]);
  // Gone already: an earlier try deleted it and stopped before the row.
  if (!person) return;
  if (
    !isSignupPlaceholder(person.externalAuthId) ||
    organization?.unclaimedUntil === null
  ) {
    throw new Error("a sign-up names an account that is not an unclaimed one");
  }
  await deleteAccount({ userId: placeholderUserId, userEmail: person.email });
};

/**
 * Starts a sign-up. Counted against the caller's address first: a refused
 * call makes nothing.
 *
 * The placeholder person, the organization with its mark and its vault,
 * the identity (a device of the placeholder, or a machine on the vault),
 * its key, the sign-up's row and the audit row are written in one
 * transaction, so a failure leaves nothing behind. The Test key is
 * seeded after it, as for a person. A sign-up whose Test key could not be
 * seeded is deleted again: the agent proves itself with that key.
 */
export const startSignup = async (
  input: StartSignupInput,
  now: Date = new Date(),
): Promise<StartSignupResult> => {
  const slot = await db.$transaction((tx) =>
    takeSignupSlot(tx, input.address, now),
  );
  if (!slot.allowed) {
    return {
      kind: "rate_limited",
      retryAfterSeconds: slot.retryAfterSeconds,
      ceiling: false,
    };
  }
  const live = await db.signup.count({
    where: { status: STATUS.unclaimed, expiresAt: { gt: now } },
  });
  if (live >= MAX_UNCLAIMED_ACCOUNTS) {
    log.error(
      { live, ceiling: MAX_UNCLAIMED_ACCOUNTS },
      "agent sign-ups refused: the ceiling on unclaimed accounts is reached",
    );
    return {
      kind: "rate_limited",
      retryAfterSeconds: CEILING_RETRY_SECONDS,
      ceiling: true,
    };
  }

  const id = randomUUID();
  const { kept, unknown } = sortAsked(input.services ?? []);
  const claimToken = `${CLAIM_TOKEN_PREFIX}${encodeSecret(randomBytes(32))}`;
  const code = userCodeFrom(claimToken);
  const expiresAt = new Date(now.getTime() + SIGNUP_CLAIM_MS);
  const placeholder = signupPlaceholder(id);

  const account = await db.$transaction(async (tx) => {
    const person = await tx.user.create({
      data: placeholder,
      select: { id: true },
    });
    const { organization, workspace } = await createOrgWithDefaultWorkspace(
      tx,
      {
        userId: person.id,
        userEmail: placeholder.email,
        orgName: "Unclaimed account",
        orgSlug: `unclaimed-${id}`,
        unclaimedUntil: expiresAt,
      },
    );
    const made = await makeAgentKeyInTx(
      tx,
      input,
      { organizationId: organization.id, vaultId: workspace.id },
      person.id,
      expiresAt,
      now,
    );
    const row = await tx.signup.create({
      data: {
        id,
        claimTokenHash: hashCredential(claimToken),
        codeHash: hashCredential(codeLabel(code)),
        computer: input.computer,
        ...keyColumns(made),
        organizationId: organization.id,
        placeholderUserId: person.id,
        name: input.name ?? null,
        kind: input.kind ?? null,
        useOnly: input.computer === "person" && input.useOnly === true,
        services: kept,
        ...(input.email ? boundTo(input.email) : {}),
        expiresAt,
        createdAt: now,
      },
      select: signupSelect,
    });
    await writeSystemAuditRowOrThrow(
      tx,
      {
        organizationId: organization.id,
        workspaceId: workspace.id,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.SIGNUP,
        status: AUDIT_STATUS.SUCCESS,
        source: AUDIT_SOURCE.API,
        // Ids and names only: never the key, the token, the code or an
        // address.
        metadata: {
          signupId: id,
          computer: input.computer,
          identityId: made.identity.id,
          keyId: made.keyId,
          vaultId: workspace.id,
          useOnly: row.useOnly,
        },
      },
      SIGNUP_SYSTEM_ACTOR,
    );
    return { row, person, organization, workspace, made };
  });

  const { row, person, organization, workspace, made } = account;
  const seeded = await seedNewOrganization(
    organization.id,
    workspace.id,
    person.id,
    placeholder.email,
  );
  if (!seeded) {
    await deleteUnclaimedAccount(row);
    await db.signup.deleteMany({ where: { id } });
    log.error({ signupId: id }, "agent sign-up undone: no Test key");
    return { kind: "unavailable" };
  }

  const mail: MailResult = input.email
    ? await mailClaimLink(input.email, input.address, now)
    : "none";
  log.info({ signupId: id, mail }, "agent sign-up started");
  return {
    kind: "started",
    started: {
      signup: {
        id,
        status: STATUS.unclaimed,
        computer: input.computer,
        claimedAs: null,
        replaceKey: false,
        expiresAt,
        openedAt: null,
        claimedAt: null,
        claimedBy: null,
        manages: false,
        organizationId: organization.id,
        vaultId: workspace.id,
        identity: made.identity,
        email: row.emailMasked,
        services: notConnected(askedOf(kept)),
      },
      key: made.token,
      claimToken,
      code: formatUserCode(code),
      unknownServices: unknown,
      mail,
    },
  };
};

// ─── Changing and deleting a sign-up, by its own key ─────────────────────────

const claimedAlready = () =>
  new ServiceError(
    "CONFLICT",
    "This sign-up is claimed: it can no longer be changed or deleted here.",
  );

export interface ChangeSignupInput {
  services?: readonly string[];
  /** A new address, lower case. `null`: bound to no address. */
  email?: string | null;
  /** The caller's address, for the mail's limits. */
  address: string;
}

export interface ChangedSignup {
  signup: SignupView;
  unknownServices: UnknownService[];
  mail: MailResult;
}

/**
 * `PATCH /v2/signups/me`: what the agent asks for, and the address the
 * claim is bound to. A new address gets the one mail. The write names the
 * unclaimed status again, so a change that crosses a claim changes nothing.
 * It is written with its audit row, in the unclaimed organization and by
 * the system, as the sign-up's own row is.
 */
export const changeSignup = async (
  caller: SignupCaller,
  input: ChangeSignupInput,
  now: Date = new Date(),
): Promise<ChangedSignup> => {
  const before = await signupRow(caller.signupId);
  if (!isUnclaimed(before) || !before.organizationId) throw claimedAlready();
  const { organizationId } = before;
  const sorted = input.services ? sortAsked(input.services) : null;
  // The address to bind, when it is not the one bound already: asking for
  // the same address again changes nothing and sends no second mail.
  const newAddress =
    typeof input.email === "string" &&
    !(before.emailHash !== null && isBoundTo(before.emailHash, input.email))
      ? input.email
      : null;
  const data = {
    ...(sorted ? { services: sorted.kept } : {}),
    ...(input.email === null ? { emailHash: null, emailMasked: null } : {}),
    ...(newAddress ? boundTo(newAddress) : {}),
  };
  // A change of nothing writes nothing: an update with no column answers a
  // count of 0, which would read as a sign-up claimed in between.
  if (Object.keys(data).length > 0) {
    const changed = await db.$transaction(async (tx) => {
      const { count } = await tx.signup.updateMany({
        where: { id: before.id, status: STATUS.unclaimed },
        data,
      });
      if (count === 0) return false;
      await writeSystemAuditRowOrThrow(
        tx,
        {
          organizationId,
          action: AUDIT_ACTIONS.UPDATE,
          resource: AUDIT_RESOURCES.SIGNUP,
          status: AUDIT_STATUS.SUCCESS,
          source: AUDIT_SOURCE.API,
          // Ids and names only. Of an address, only that one was bound or
          // cleared: never the address, its hash or its masked form.
          metadata: {
            signupId: before.id,
            ...(caller.identity
              ? {
                  identityId: caller.identity.identityId,
                  keyId: caller.identity.authKeyId,
                }
              : {}),
            ...(sorted ? { services: sorted.kept } : {}),
            ...(input.email === null
              ? { email: "cleared" }
              : newAddress
                ? { email: "bound" }
                : {}),
          },
        },
        SIGNUP_SYSTEM_ACTOR,
      );
      return true;
    });
    if (!changed) throw claimedAlready();
  }
  const mail: MailResult = newAddress
    ? await mailClaimLink(newAddress, input.address, now)
    : "none";
  return {
    signup: await viewOf(caller.signupId),
    unknownServices: sorted?.unknown ?? [],
    mail,
  };
};

/**
 * `DELETE /v2/signups/me`: the unclaimed account goes first, and the key
 * and every session with it, then the row. A row left behind by a failure
 * between the two names an account that is gone: its link claims nothing,
 * and the hourly clean-up deletes it at its end.
 */
export const deleteSignup = async (caller: SignupCaller): Promise<void> => {
  const row = await signupRow(caller.signupId);
  if (!isUnclaimed(row)) throw claimedAlready();
  await deleteUnclaimedAccount(row);
  await db.signup.deleteMany({
    where: { id: row.id, status: STATUS.unclaimed },
  });
  log.info({ signupId: row.id }, "agent sign-up deleted by its agent");
};

// ─── The claim page's reads ───────────────────────────────────────────────────

/** Marks the link opened, once. A row another call marked is left. */
const markOpened = (
  client: Prisma.TransactionClient,
  row: SignupRow,
  now: Date,
) =>
  row.openedAt === null && isUnclaimed(row)
    ? client.signup.updateMany({
        where: { id: row.id, openedAt: null },
        data: { openedAt: now },
      })
    : null;

/**
 * `POST /v2/signups/lookup`: what the page shows of the sign-up a claim
 * link names, before any sign-in. `null` for a token that names none, or
 * one whose week is over: both read the same. A claimed one still answers,
 * so its link says who claimed. The code is the token's own
 * (`userCodeFrom`): whoever holds the link may see it.
 */
export const lookUpSignup = async (
  claimToken: string,
  now: Date = new Date(),
): Promise<SignupClaimView | null> => {
  const row = await db.signup.findFirst({
    where: { claimTokenHash: { in: credentialHashCandidates(claimToken) } },
    select: signupSelect,
  });
  if (!row || (isUnclaimed(row) && !isLive(row, now))) return null;
  await markOpened(db, row, now);
  return toClaimView(row, userCodeFrom(claimToken));
};

/**
 * The signed-in person at the claim page. `provesEmail`: their sign-in
 * proved they own `userEmail` (`sessionProvesEmail`). A sign-up bound to an
 * address is theirs only then: a sign-in that merely carries the address
 * claims nothing by it.
 */
export interface SignedInPerson extends SessionUserContext {
  provesEmail: boolean;
}

/** That person, in the organization they chose. */
export interface ClaimPerson
  extends
    SignedInPerson,
    Pick<
      AuthContext,
      "organizationId" | "scope" | "workspaceId" | "permissions"
    > {}

export type CodeResult<T> =
  | { kind: "ok"; value: T }
  /** Not a live code for this person. Counted against them. */
  | { kind: "wrong" }
  | { kind: "locked"; retryAfterSeconds: number };

/**
 * The live sign-up a typed code names for this person: one bound to the
 * address they signed in with, and proved. A sign-up bound to no address
 * has no mailed link, so no code finds it. `null` for everything else, and
 * all of it reads the same from outside.
 */
const signupOfCode = async (
  tx: Prisma.TransactionClient,
  person: SignedInPerson,
  typed: string,
  now: Date,
): Promise<{ row: SignupRow; code: string } | null> => {
  const code = normalizeUserCode(typed);
  if (!code || !person.provesEmail) return null;
  const row = await tx.signup.findFirst({
    where: {
      emailHash: {
        in: credentialHashCandidates(
          emailLabel(person.userEmail.toLowerCase()),
        ),
      },
      codeHash: { in: credentialHashCandidates(codeLabel(code)) },
      status: STATUS.unclaimed,
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: "desc" },
    select: signupSelect,
  });
  return row ? { row, code } : null;
};

/**
 * `POST /v2/signups/verify`: the mailed link's page. The person's tries
 * are taken one at a time, and a code that finds nothing is one wrong try.
 * The person alone: a sign-up is found by their address and the code, in
 * whatever organization they are, or in none yet.
 */
export const verifySignupCode = (
  person: SignedInPerson,
  typed: string,
  now: Date = new Date(),
): Promise<CodeResult<SignupClaimView>> =>
  db.$transaction(async (tx): Promise<CodeResult<SignupClaimView>> => {
    const tries = await lockCodeTries(tx, person.userId, now);
    if (!tries.allowed) {
      return { kind: "locked", retryAfterSeconds: tries.retryAfterSeconds };
    }
    const found = await signupOfCode(tx, person, typed, now);
    if (!found) {
      await recordWrongSignupCode(tx, person.userId, now);
      return { kind: "wrong" };
    }
    await markOpened(tx, found.row, now);
    return { kind: "ok", value: await toClaimView(found.row, found.code) };
  });

// ─── The claim ────────────────────────────────────────────────────────────────

/**
 * What proves a claim: the link's token, or the code typed after the mail.
 * A route sends exactly one. With both the code counts, and with neither
 * nothing is proven.
 */
export interface ClaimProof {
  claimToken?: string;
  code?: string;
}

export interface ClaimChoice {
  /** What the agent becomes: the person's device, or a machine. */
  as: IdentityKind;
  /** A vault of the call's organization, or a new one made for the agent. */
  vault: { id: string } | { new: true };
  /** A machine's name. Unset: what the agent calls itself. */
  name?: string;
  /**
   * A device's key may manage as the person. Off for a sign-up that asked
   * for use only. A machine never manages.
   */
  manage: boolean;
}

export interface ClaimedSignup {
  id: string;
  organizationId: string;
  vaultId: string;
  claimedAs: IdentityKind;
  identity: SignupIdentity;
  manages: boolean;
  /** The agent's key must fetch its replacement: the person picked the
   *  other kind. */
  replaceKey: boolean;
  services: AskedServiceState[];
}

export type ClaimResult =
  | { kind: "claimed"; claimed: ClaimedSignup }
  /** Not a live link or code. A wrong code is counted. */
  | { kind: "wrong" }
  | { kind: "locked"; retryAfterSeconds: number }
  /** Bound to another address than the person's. */
  | { kind: "bound"; email: string };

/** What a claim made for the agent: the identity and the key on it. */
interface MadeForAgent {
  identity: SignupIdentity;
  key: { id: string; name: string };
  manages: boolean;
  /** The key is a new one, of the other family: the agent fetches it. */
  replaced: boolean;
}

type Claimed = { row: SignupRow; vaultId: string; made: MadeForAgent };

/** What a vault made for an agent is called when its name will not do. */
const DEFAULT_VAULT_NAME = "Agent";

/**
 * The person's vault for a claim: one of the call's organization they can
 * use, and for a machine one they manage too. A machine belongs to its
 * vault, so it goes only where its person may rename, share and delete.
 */
const assertClaimVault = async (
  person: ClaimPerson,
  vaultId: string,
  as: IdentityKind,
): Promise<void> => {
  const vault = { id: vaultId, organizationId: person.organizationId };
  const inOrganization = await db.workspace.count({ where: vault });
  if (inOrganization === 0 || !(await canUseVault(person.userId, vault))) {
    throw new ServiceError("NOT_FOUND", "No such vault that you can use.");
  }
  if (
    as === "machine" &&
    !(await manageableVaults(person, [vault])).has(vaultId)
  ) {
    throw cannotManageVault();
  }
};

/**
 * A vault for the agent, made by the person who claims, so they manage
 * it. Named as the agent calls itself, with the first free number after
 * it: two vaults may share a name, and a list of them reads better when
 * they do not.
 */
const vaultForAgentInTx = async (
  tx: Prisma.TransactionClient,
  person: ClaimPerson,
  agentName: string | null,
): Promise<{ id: string; name: string }> => {
  const given = agentName?.trim() ?? "";
  const base =
    given.length >= 2 && /[a-z0-9]/i.test(given) ? given : DEFAULT_VAULT_NAME;
  const name =
    (await firstUntakenName(
      base,
      MAX_WORKSPACE_NAME_LEN,
      async (name) =>
        (await tx.workspace.count({
          where: { organizationId: person.organizationId, name },
        })) > 0,
    )) ?? base.slice(0, MAX_WORKSPACE_NAME_LEN);
  const vault = await createWorkspaceInTx(
    tx,
    person.userId,
    person.userEmail,
    name,
    person.organizationId,
  );
  return { id: vault.id, name };
};

/**
 * Locks the agent's key in the unclaimed account and says whether it still
 * works. A claim of the other kind asks first, as moving the key does, so
 * a key that was signed out, ran out or is gone gets no replacement to
 * fetch. The lock holds a sign-out back until the claim is done.
 */
const lockLiveSignupKeyInTx = async (
  tx: Prisma.TransactionClient,
  row: { keyTokenId: string; organizationId: string },
  now: Date,
): Promise<boolean> => {
  const { keyTokenId, organizationId } = row;
  await tx.$queryRaw`SELECT id FROM identity_auth_keys
    WHERE token_id = ${keyTokenId} AND organization_id = ${organizationId}
    FOR UPDATE`;
  const live = await tx.identityAuthKey.count({
    where: { tokenId: keyTokenId, organizationId, ...liveAuthKeyWhere(now) },
  });
  return live > 0;
};

/**
 * Makes what the person chose for the agent in their organization, and
 * the key on it. The kind the agent's key is of moves that key: the token
 * the agent holds is the same, and from this write it is a key of the new
 * device or machine. The other kind gets a key of its own family, whose
 * token is dropped here: nobody holds it until the agent fetches the key
 * (`replaceSignupKey`), which gives the row a new token.
 *
 * `null` when the agent's key is no live key of the unclaimed account any
 * more. The caller throws, so what was made is rolled back.
 */
const makeForAgentInTx = async (
  tx: Prisma.TransactionClient,
  row: SignupRow & { organizationId: string },
  person: ClaimPerson,
  choice: ClaimChoice,
  vaultId: string,
  now: Date,
): Promise<MadeForAgent | null> => {
  const { organizationId, userId } = person;
  const moves = choice.as === identityKindFor(computerOf(row.computer));
  if (!moves && !(await lockLiveSignupKeyInTx(tx, row, now))) return null;
  if (choice.as === "device") {
    const manage = choice.manage && !row.useOnly;
    const done = moves
      ? await claimDeviceKeyInTx(
          tx,
          {
            keyTokenId: row.keyTokenId,
            fromOrganizationId: row.organizationId,
            organizationId,
            userId,
            deviceName: row.name,
            manage,
          },
          now,
        )
      : await signInDeviceInTx(
          tx,
          {
            organizationId,
            userId,
            deviceId: null,
            deviceName: row.name,
            agentKind: row.kind,
            useOnly: !manage,
          },
          now,
        );
    if (!done) return null;
    return {
      identity: { id: done.device.id, kind: "device", name: done.device.name },
      key: { id: done.key.id, name: done.key.name },
      manages: done.manages,
      replaced: !moves,
    };
  }
  const machine = await createMachineInTx(tx, {
    organizationId,
    vaultId,
    name: await freeMachineNameInTx(
      tx,
      vaultId,
      choice.name ?? row.name ?? DEFAULT_MACHINE_NAME,
    ),
    description: null,
    createdByUserId: userId,
    createdByKeyId: null,
  });
  const ref = { id: machine.id, organizationId };
  const key = moves
    ? await claimAuthKeyInTx(
        tx,
        {
          keyTokenId: row.keyTokenId,
          fromOrganizationId: row.organizationId,
          machine: ref,
          createdByUserId: userId,
        },
        now,
      )
    : (
        await createAuthKeyInTx(tx, {
          machine: ref,
          name: SIGNUP_KEY_NAME,
          expiresAt: null,
          createdByUserId: userId,
          createdByKeyId: null,
        })
      ).key;
  if (!key) return null;
  return {
    identity: { id: machine.id, kind: "machine", name: machine.name },
    key: { id: key.id, name: key.name },
    manages: false,
    replaced: !moves,
  };
};

/** Who a claim's audit rows name: the person who claims, in their organization. */
interface ClaimAuditActor {
  organizationId: string;
  userId: string;
  userEmail: string;
  source: AuditSource;
}

/**
 * The audit rows of what a claim made for the agent, as making each by
 * hand writes them. A device has no vault, so its rows name the
 * organization only.
 */
const auditMadeInTx = async (
  tx: Prisma.TransactionClient,
  audit: ClaimAuditActor,
  made: MadeForAgent,
  vaultId: string,
  signupId: string,
): Promise<void> => {
  const { identity, key } = made;
  const rows =
    identity.kind === "device"
      ? [
          {
            resource: AUDIT_RESOURCES.DEVICE,
            metadata: { deviceId: identity.id, name: identity.name },
          },
          {
            resource: AUDIT_RESOURCES.DEVICE_KEY,
            metadata: {
              deviceKeyId: key.id,
              deviceId: identity.id,
              deviceName: identity.name,
              manages: made.manages,
            },
          },
        ]
      : [
          {
            resource: AUDIT_RESOURCES.IDENTITY,
            workspaceId: vaultId,
            metadata: { identityId: identity.id, name: identity.name },
          },
          {
            resource: AUDIT_RESOURCES.AUTH_KEY,
            workspaceId: vaultId,
            metadata: {
              authKeyId: key.id,
              name: key.name,
              identityId: identity.id,
              identityName: identity.name,
            },
          },
        ];
  for (const { metadata, ...row } of rows) {
    await writeAuditRowOrThrow(tx, {
      ...audit,
      ...row,
      action: AUDIT_ACTIONS.CREATE,
      status: AUDIT_STATUS.SUCCESS,
      metadata: { ...metadata, signupId },
    });
  }
};

const signupKeyGone = () =>
  new ServiceError(
    "NOT_FOUND",
    "This sign-up is over: its key was signed out. The agent can run onecli signup again.",
  );

/**
 * `POST /v2/signups/{id}/claim`: a signed-in person approves the agent
 * into the organization of their call, as their device or as a machine.
 *
 * First, outside any transaction: the vault, when one is named, must be
 * one of the call's organization that the person can use, and manage for
 * a machine (`assertClaimVault`).
 *
 * Then in one transaction: the sign-up's row is locked, so two claims
 * decide it once. The proof is checked (the link's token in constant time,
 * or the typed code under the person's count of wrong codes). A sign-up
 * bound to an address is claimed only by a sign-in that proved that
 * address. A new vault is made when the person asked for one. The device
 * or machine is made, with its key (`makeForAgentInTx`), and its audit
 * rows. The row is marked claimed and forgets the bound address.
 *
 * After it: the unclaimed account is deleted, and the sessions the key
 * started there with it. A failure there leaves the claim done, and the
 * hourly clean-up deletes what is left.
 */
export const claimSignup = async (
  person: ClaimPerson,
  id: string,
  proof: ClaimProof,
  choice: ClaimChoice,
  now: Date = new Date(),
): Promise<ClaimResult> => {
  const { claimToken, code } = proof;
  const byCode = code !== undefined;
  if ("id" in choice.vault) {
    await assertClaimVault(person, choice.vault.id, choice.as);
  }
  const audit: ClaimAuditActor = {
    organizationId: person.organizationId,
    userId: person.userId,
    userEmail: person.userEmail,
    source: AUDIT_SOURCE.API,
  };
  const result = await withAuditTx(
    async (
      tx,
    ): Promise<Exclude<ClaimResult, { kind: "claimed" }> | Claimed> => {
      if (byCode) {
        const tries = await lockCodeTries(tx, person.userId, now);
        if (!tries.allowed) {
          return { kind: "locked", retryAfterSeconds: tries.retryAfterSeconds };
        }
      }
      await tx.$queryRaw`SELECT id FROM signups WHERE id = ${id} FOR UPDATE`;
      const row = await tx.signup.findUnique({
        where: { id },
        select: signupSelect,
      });
      // The token is compared for a sign-up that is not there too, so a
      // guess at an id costs what a guess at a token costs.
      const proven =
        code !== undefined
          ? (await signupOfCode(tx, person, code, now))?.row.id === id
          : claimToken !== undefined &&
            matchCredential(claimToken, row?.claimTokenHash ?? NO_ROW_HASH) !==
              null;
      if (!row || !isLive(row, now) || !proven) {
        if (byCode) await recordWrongSignupCode(tx, person.userId, now);
        return { kind: "wrong" };
      }
      if (
        row.emailHash &&
        !(person.provesEmail && isBoundTo(row.emailHash, person.userEmail))
      ) {
        return { kind: "bound", email: row.emailMasked ?? "***" };
      }
      const { organizationId } = row;
      if (!organizationId) return { kind: "wrong" };
      let vaultId: string;
      if ("id" in choice.vault) {
        vaultId = choice.vault.id;
      } else {
        const vault = await vaultForAgentInTx(tx, person, row.name);
        await writeAuditRowOrThrow(tx, {
          ...audit,
          workspaceId: vault.id,
          action: AUDIT_ACTIONS.CREATE,
          resource: AUDIT_RESOURCES.WORKSPACE,
          status: AUDIT_STATUS.SUCCESS,
          metadata: { vaultId: vault.id, name: vault.name, signupId: id },
        });
        vaultId = vault.id;
      }
      const made = await makeForAgentInTx(
        tx,
        { ...row, organizationId },
        person,
        choice,
        vaultId,
        now,
      );
      if (!made) throw signupKeyGone();
      await tx.signup.update({
        where: { id },
        data: {
          status: STATUS.claimed,
          claimedAt: now,
          claimedByUserId: person.userId,
          claimedOrganizationId: person.organizationId,
          claimedVaultId: vaultId,
          claimedAs: choice.as,
          replaceKeyId: made.replaced ? made.key.id : null,
          // The address was needed to bind the claim, and is not after it.
          emailHash: null,
          emailMasked: null,
          // From here it is when the row itself is deleted.
          expiresAt: new Date(now.getTime() + SIGNUP_KEPT_MS),
        },
      });
      await auditMadeInTx(tx, audit, made, vaultId, id);
      return { row, vaultId, made };
    },
    (done) =>
      "row" in done
        ? {
            ...audit,
            workspaceId: done.vaultId,
            action: AUDIT_ACTIONS.UPDATE,
            resource: AUDIT_RESOURCES.SIGNUP,
            // Ids only: never the token, the code or an address.
            metadata: {
              signupId: id,
              claimedAs: choice.as,
              identityId: done.made.identity.id,
              keyId: done.made.key.id,
              vaultId: done.vaultId,
              manages: done.made.manages,
              replaceKey: done.made.replaced,
              by: byCode ? "code" : "link",
            },
          }
        : null,
  );
  if (!("row" in result)) return result;

  const { row, vaultId, made } = result;
  // The person asked for a new vault, and the claim made it.
  if (!("id" in choice.vault)) {
    getProductEvents().vaultCreated({
      userId: person.userId,
      vaultId,
      origin: "claim",
    });
  }
  await settleClaimedSignup(row).catch((err: unknown) => {
    log.warn(
      { err, signupId: id },
      "the unclaimed account of a claimed sign-up was not deleted: the clean-up will",
    );
  });
  // Approving an agent counts as running the first-run steps, as approving
  // `onecli login` does. Best effort: it never fails the claim.
  await markOnboardingCompleteForUser(person.userId).catch((err: unknown) => {
    log.warn(
      { err, signupId: id },
      "the first-run steps were not marked done after a claim",
    );
  });
  log.info(
    { signupId: id, claimedAs: choice.as, replaceKey: made.replaced, byCode },
    "agent sign-up claimed",
  );
  return {
    kind: "claimed",
    claimed: {
      id,
      organizationId: person.organizationId,
      vaultId,
      claimedAs: choice.as,
      identity: made.identity,
      manages: made.manages,
      replaceKey: made.replaced,
      services: await askedStatesIn(
        usableServicesOf({
          organizationId: person.organizationId,
          id: vaultId,
        }),
        askedOf(row.services),
      ),
    },
  };
};

const nothingToReplace = () =>
  new ServiceError(
    "CONFLICT",
    "This key needs no replacement: keep using it. GET /v2/signups/me says replaceKey: true when it does.",
  );

/**
 * `POST /v2/signups/me/key`: the agent's key fetches the key its claim made
 * of the other kind, once. The waiting key gets a new token, the one
 * answered here, and the agent's old key stops wherever it still has a
 * row. The row is locked, so two fetches give one key: the second is told
 * there is nothing to replace. Written with a system audit row in the
 * claimer's organization: no person made this call.
 */
export const replaceSignupKey = async (
  caller: SignupCaller,
  now: Date = new Date(),
): Promise<{ key: string }> => {
  const { signupId } = caller;
  const key = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM signups WHERE id = ${signupId} FOR UPDATE`;
    const row = await tx.signup.findUnique({
      where: { id: signupId },
      select: signupSelect,
    });
    if (!row) throw noSignup();
    const organizationId = row.claimedOrganizationId;
    if (!row.replaceKeyId || !organizationId) throw nothingToReplace();
    const waiting = await tx.identityAuthKey.findFirst({
      where: { id: row.replaceKeyId, organizationId, revokedAt: null },
      select: {
        id: true,
        identity: {
          select: { id: true, vaultId: true, userId: true, deletedAt: true },
        },
      },
    });
    const owner = waiting ? identityOwnerOf(waiting.identity) : null;
    if (!waiting || !owner || waiting.identity.deletedAt) {
      throw new ServiceError(
        "NOT_FOUND",
        "The key made for you is gone: your person signed it out or deleted it. Run onecli signup again.",
      );
    }
    const made = makeCredential(
      owner.kind === "machine" ? "authKey" : "device",
    );
    await tx.identityAuthKey.update({
      where: { id: waiting.id },
      data: { tokenId: made.tokenId, secretHash: made.secretHash },
    });
    await tx.identityAuthKey.updateMany({
      where: { tokenId: row.keyTokenId, revokedAt: null },
      data: { revokedAt: now },
    });
    await tx.signup.update({
      where: { id: signupId },
      data: { ...keyColumns(made), replaceKeyId: null },
    });
    await writeSystemAuditRowOrThrow(
      tx,
      {
        organizationId,
        ...(owner.kind === "machine" ? { workspaceId: owner.vaultId } : {}),
        action: AUDIT_ACTIONS.REGENERATE,
        resource:
          owner.kind === "machine"
            ? AUDIT_RESOURCES.AUTH_KEY
            : AUDIT_RESOURCES.DEVICE_KEY,
        status: AUDIT_STATUS.SUCCESS,
        source: AUDIT_SOURCE.API,
        // Ids only: never a key.
        metadata: {
          signupId,
          keyId: waiting.id,
          identityId: waiting.identity.id,
        },
      },
      SIGNUP_SYSTEM_ACTOR,
    );
    return made.token;
  });
  log.info({ signupId }, "agent sign-up key replaced");
  return { key };
};

/**
 * Deletes the unclaimed account a claimed sign-up came from, then clears
 * its ids from the row. The claim calls it, and the hourly clean-up calls
 * it again for a row that still names one.
 */
export const settleClaimedSignup = async (row: {
  id: string;
  organizationId: string | null;
  placeholderUserId: string | null;
}): Promise<void> => {
  await deleteUnclaimedAccount(row);
  await db.signup.updateMany({
    where: { id: row.id, status: STATUS.claimed },
    data: { organizationId: null, placeholderUserId: null },
  });
};

/**
 * Deletes an unclaimed sign-up whose week is over: its account, then its
 * row. For the hourly clean-up. A row a person claimed in between is left.
 */
export const endUnclaimedSignup = async (row: {
  id: string;
  organizationId: string | null;
  placeholderUserId: string | null;
}): Promise<boolean> => {
  await deleteUnclaimedAccount(row);
  const { count } = await db.signup.deleteMany({
    where: { id: row.id, status: STATUS.unclaimed },
  });
  return count > 0;
};

// ─── What agents asked for, on a vault ────────────────────────────────────────

/** An asked service a vault does not have yet. */
export interface RequestedService extends AskedService {
  requestedAt: Date;
}

/** The claimed sign-ups whose asked services a vault still lists. */
const requestedWhere = (
  vault: { organizationId: string; id: string },
  now: Date,
) =>
  ({
    // The organization is named beside the vault, as every read is fenced.
    claimedOrganizationId: vault.organizationId,
    claimedVaultId: vault.id,
    status: STATUS.claimed,
    servicesDismissedAt: null,
    expiresAt: { gt: now },
  }) satisfies Prisma.SignupWhereInput;

/**
 * What agents asked for when their sign-up was claimed into this vault,
 * and the vault does not have yet: newest first, each name once. The
 * claimed sign-ups are read a page at a time, until the list is full or
 * there are no more: newer ones that asked only for what is connected
 * never hide an older one. The vault's services are read once for all of
 * them. The caller has shown the vault is theirs to read.
 */
export const requestedServicesOf = async (
  vault: { organizationId: string; id: string },
  now: Date = new Date(),
): Promise<RequestedService[]> => {
  const requested: RequestedService[] = [];
  const seen = new Set<string>();
  const services = usableServicesOf(vault);
  let skip = 0;
  while (requested.length < REQUESTED_SHOWN) {
    const rows = await db.signup.findMany({
      where: {
        ...requestedWhere(vault, now),
        NOT: { services: { isEmpty: true } },
      },
      orderBy: [{ claimedAt: "desc" }, { id: "desc" }],
      skip,
      take: REQUESTED_ROWS_PAGE,
      select: { services: true, claimedAt: true },
    });
    const newest = new Map<string, Date>();
    for (const row of rows) {
      for (const name of row.services) {
        if (!seen.has(name) && row.claimedAt) {
          seen.add(name);
          newest.set(name, row.claimedAt);
        }
      }
    }
    const states = await askedStatesIn(services, askedOf([...newest.keys()]));
    for (const { name, kind, state } of states) {
      if (state === "asked") {
        requested.push({ name, kind, requestedAt: newest.get(name) ?? now });
      }
    }
    if (rows.length < REQUESTED_ROWS_PAGE) break;
    skip += rows.length;
  }
  return requested.slice(0, REQUESTED_SHOWN);
};

/**
 * Empties a vault's list of asked services, in the caller's transaction.
 * Answers how many sign-ups were cleared.
 */
export const clearRequestedServicesInTx = async (
  tx: Prisma.TransactionClient,
  vault: { organizationId: string; id: string },
  now: Date,
): Promise<number> => {
  const { count } = await tx.signup.updateMany({
    where: requestedWhere(vault, now),
    data: { servicesDismissedAt: now },
  });
  return count;
};
