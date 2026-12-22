import { createEditionSlot } from "../edition-state";

/**
 * What ending a departed member's sign-in did: their sign-in was disabled
 * because the organization owned it, only the membership went (they sign in
 * elsewhere too), nothing to do, or the attempt failed (logged; the removal
 * stands).
 */
export type SignOutOutcome =
  | "disabled"
  | "membership_only"
  | "skipped"
  | "failed";

/**
 * The moments in a member's life an edition may want to intervene at.
 *
 * Adding people, listing them and removing them are free, and that is the
 * decision this seam exists to honour. What a build may add: a cap on
 * seats, roles that an outside directory sets, and signing a departing
 * member out of a sign-in the organization owns. Its defaults are what an
 * install without them does: no seat cap, no directory, and nothing to sign
 * out of.
 *
 * Deliberately an edition SLOT rather than a `SessionHooks`-style parameter:
 * session hooks are handed to `createApiApp`, and the web's server actions
 * never call it (`apps/web/src/lib/init/server.ts` runs `ensureEditionDefaults()`
 * instead), so a host-passed hook would never be injected on the path that
 * adds people.
 */
/** One person who can use a vault, as its card lists them. */
export interface VaultMemberView {
  id: string;
  name: string;
  email: string;
  image: string | null;
}

/** The first few people of a vault, and how many there are in all. */
export interface VaultMemberTally {
  members: VaultMemberView[];
  count: number;
}

export interface TeamHooks {
  /**
   * The people who can use each vault, for the vaults page: the first
   * `shown` of each by how long they have had it, and the whole count.
   * Default: nobody, so a card shows no faces.
   */
  vaultMembers(
    organizationId: string,
    vaultIds: string[],
    shown: number,
  ): Promise<Map<string, VaultMemberTally>>;
  /**
   * Runs before a new seat is offered in the organization. Throws to
   * refuse, for example once every seat is spoken for. Offering the same
   * seat again does not reach here: it is already counted.
   */
  beforeAddingSeat(organizationId: string): Promise<void>;
  /**
   * Runs after someone becomes a member, so an edition can set the role an
   * outside directory dictates rather than the one they were offered.
   */
  afterMemberJoined(organizationId: string, userId: string): Promise<void>;
  /**
   * The members whose role an outside directory sets, so the team page can
   * lock their role editor. Default: none.
   */
  membersWithManagedRoles(organizationId: string): Promise<string[]>;
  /**
   * Runs after a member was removed, to end the sign-in their organization
   * owned. Never throws. `membershipCount` is how many organizations they
   * belonged to before the removal. Default: there is nothing to end.
   */
  afterMemberRemoved(params: {
    organizationId: string;
    userId: string;
    externalAuthId: string;
    membershipCount: number;
  }): Promise<SignOutOutcome>;
}

const noopTeamHooks: TeamHooks = {
  vaultMembers: async () => new Map(),
  beforeAddingSeat: async () => {},
  afterMemberJoined: async () => {},
  membersWithManagedRoles: async () => [],
  afterMemberRemoved: async () => "skipped",
};

// Edition default: cloud injects its implementation through
// `ensureEditionDefaults()`, which keeps the services behind it out of
// client bundles. Without it the defaults above serve.
const slot = createEditionSlot<TeamHooks>("teamHooks", noopTeamHooks);

/** Package-internal: the edition-defaults injector. Not exported from the barrel. */
export const setDefaultTeamHooks = (h: TeamHooks) => slot.setCloudDefault(h);

/** Package-internal: the self-host path, and test overrides. */
export const initTeamHooks = (h: TeamHooks | null) => slot.init(h);

export const getTeamHooks = (): TeamHooks => slot.get();

/**
 * The team hooks when the host wired them, else `undefined`: for a read
 * that only decorates its answer and must not fail a host without them.
 */
export const teamHooksIfWired = (): TeamHooks | undefined => slot.tryGet();
