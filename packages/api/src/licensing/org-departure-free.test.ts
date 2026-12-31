import { afterEach, describe, expect, it, vi } from "vitest";

// ── Org departure is FREE — and stays free ─────────────────────────────────
//
// Member departure must keep working in a build with no added features: a
// member (or a flat-team admin) removing a membership is how an org sheds
// members. Nothing pinned that before: a feature gate added to removeMember
// would have silently killed it.
//
// Behavioral, with a recording proxy db: the departure path completes with
// the no-op team hooks a build without added features uses, the owner-block
// still holds (a domain rule), voluntary leave never revokes the login, and
// the POSITIVE CONTROL proves this harness would catch a refusal: team hooks
// that refuse make removeMember fail.

vi.hoisted(() => {
  process.env.SECRET_ENCRYPTION_KEY ??= "test-secret";
});

const store = vi.hoisted(() => ({
  role: "member" as string,
  calls: [] as string[],
}));

// A proxy double: every model.method resolves a benign empty, recorded by
// name; targeted overrides below. Departure touches many tables — what
// matters here is which gates fire, not row plumbing.
vi.mock("@onecli/db", () => {
  const record = (name: string, value: unknown) => async () => {
    store.calls.push(name);
    return value;
  };
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => {
          if (method === "findUnique" && name === "organizationMember") {
            return record(`${name}.findUnique`, {
              role: store.role,
              userEmail: "leaver@example.com",
              user: { externalAuthId: "ext-1" },
            });
          }
          if (method === "count") return record(`${name}.count`, 1);
          if (method === "findMany") return record(`${name}.findMany`, []);
          if (method === "updateManyAndReturn") {
            return record(`${name}.updateManyAndReturn`, []);
          }
          if (method === "findFirst") return record(`${name}.findFirst`, null);
          return record(`${name}.${method}`, { count: 0 });
        },
      },
    );
  const db: object = new Proxy(
    {},
    {
      get: (_t, name: string) => {
        if (name === "$transaction") {
          return async (run: (tx: unknown) => Promise<unknown>) => run(db);
        }
        // The removal's lock, its one raw statement here: it writes no row.
        if (name === "$executeRaw") return async () => 0;
        return model(name);
      },
    },
  );
  return { Prisma: {}, db };
});

import {
  findDeletableWorkspaces,
  removeMember,
} from "../services/team-service";
import { initTeamHooks, type TeamHooks } from "../providers/hooks/team-hooks";
import { ServiceError } from "../services/errors";

// The free service reaches the edition through the team hooks. The stand-in
// ends nothing, the same as the default a build without private code uses,
// so both test lanes walk the same path (on cloud a bare slot would refuse to
// resolve). What the hosted build ends on removal is private code with its
// own tests.
const standInTeamHooks: TeamHooks = {
  beforeAddingSeat: async () => {},
  afterMemberJoined: async () => {},
  membersWithManagedRoles: async () => [],
  vaultMembers: async () => new Map(),
  afterMemberRemoved: async () => "skipped",
};
initTeamHooks(standInTeamHooks);

describe("org departure stays free (the deliberate escape)", () => {
  afterEach(() => {
    initTeamHooks(standInTeamHooks);
    store.role = "member";
    store.calls = [];
  });

  it("removeMember completes, never a refusal", async () => {
    // Voluntary-leave shape: revokeIdentity:false ⇒ "skipped" — the leaver
    // keeps their own login, and the hosted sign-in is never consulted.
    await expect(
      removeMember("org-1", "user-2", { revokeIdentity: false }),
    ).resolves.toBe("skipped");
    // The membership row actually went — departure worked, not just no-op'd.
    expect(store.calls).toContain("organizationMember.delete");
  });

  it("the owner-block is a domain rule, alive without added features", async () => {
    store.role = "owner";
    await expect(removeMember("org-1", "user-2")).rejects.toThrow(
      "The organization owner cannot be removed",
    );
  });

  it("findDeletableWorkspaces answers: the leave dialog's warning", async () => {
    // The dialog that tells a leaver which workspaces vanish with them; a
    // gate here would make voluntary leave silently lossy.
    await expect(findDeletableWorkspaces("org-1", "user-2")).resolves.toEqual(
      [],
    );
  });

  it("positive control: team hooks that refuse DO fail removeMember here", async () => {
    // Proves this harness surfaces a refusal, so the passing arms above mean
    // removeMember truly has none, not that the mock swallowed it.
    initTeamHooks({
      ...standInTeamHooks,
      afterMemberRemoved: async () => {
        throw new ServiceError(
          "FORBIDDEN",
          "Not available on this deployment.",
        );
      },
    });
    await expect(removeMember("org-1", "user-2")).rejects.toThrow(
      "Not available on this deployment.",
    );
  });
});
