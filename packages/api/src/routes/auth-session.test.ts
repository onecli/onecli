import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "../providers/types";

// Route-level tests for the identity-conflict seam in GET /auth/session: a
// session whose email belongs to a user with a DIFFERENT externalAuthId is
// decided by the resolveIdentityConflict hook — the default preserves the
// historical always-link behavior; a rejecting hook turns the sign-in into 409.

// Select default identity handling before any import evaluates.
await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(false);
});

const { PrismaClientKnownRequestError } = vi.hoisted(() => {
  class HoistedPrismaError extends Error {
    code: string;
    constructor(message: string, code: string) {
      super(message);
      this.code = code;
    }
  }
  return { PrismaClientKnownRequestError: HoistedPrismaError };
});

/** A user row as the mock stores it. */
interface StoredUser {
  id: string;
  email: string;
  externalAuthId: string;
  name?: string | null;
}

const state = vi.hoisted(() => ({
  session: null as SessionUser | null,
  dbUser: null as StoredUser | null,
  /**
   * Rows the reads after the first one find, in order (a row another
   * request wrote in between). Unset: every read finds `dbUser`.
   */
  laterReads: [] as (StoredUser | null)[],
  /**
   * The row the re-point's read under the lock finds (another request
   * re-pointed it in between). Unset: the row the last read found.
   */
  rowAtLock: null as StoredUser | null,
  lastRead: null as StoredUser | null,
  /** Errors the next writes throw, in order (each is still recorded). */
  writeErrors: [] as Error[],
  writes: [] as { op: "create" | "update"; data: Record<string, unknown> }[],
  defaultWorkspace: null as { id: string; organizationId: string } | null,
  bootstraps: 0,
  /** What the bootstrap answers: made a new organization, or found one. */
  bootstrapCreated: true,
  /** The person joined an organization and has no vault in it. */
  memberWithNoVault: false,
  /** Every step that touches identity, in the order it ran. */
  order: [] as string[],
}));

vi.mock("@onecli/db", () => {
  const asRead = (row: StoredUser | null | undefined) =>
    row
      ? {
          id: row.id,
          email: row.email,
          externalAuthId: row.externalAuthId,
          name: row.name ?? null,
        }
      : null;
  const write =
    (op: "create" | "update") =>
    async (args: { data: Record<string, unknown> }) => {
      state.order.push(op);
      state.writes.push({ op, data: args.data });
      const error = state.writeErrors.shift();
      if (error) throw error;
      return { id: "user-1", email: "guy@acme.com", name: "Guy" };
    };
  return {
    Prisma: { JsonNull: null, PrismaClientKnownRequestError },
    db: {
      // The read of the oldest vault shared with a person who made none:
      // nothing is shared with anyone here.
      workspace: { findFirst: async () => null },
      user: {
        findUnique: async () => {
          const later = state.order.includes("findUnique");
          state.order.push("findUnique");
          const row =
            later && state.laterReads.length > 0
              ? state.laterReads.shift()
              : state.dbUser;
          state.lastRead = row ?? null;
          return asRead(row);
        },
        create: write("create"),
        update: write("update"),
      },
      // The re-point's transaction: the row lock, the read under it, and
      // its write.
      $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
        run({
          $queryRaw: async () => {
            state.order.push("lock");
            return [];
          },
          user: {
            // The lock's read: the row only while it still has the email.
            findFirst: async (args: { where: { email: string } }) => {
              state.order.push("read-locked");
              const row = state.rowAtLock ?? state.lastRead;
              return row?.email === args.where.email ? asRead(row) : null;
            },
            update: write("update"),
          },
        }),
    },
  };
});

// The org/workspace side is stateful: the default (proj-1) takes the
// established-user path (no bootstrap); onUserCreated-seam tests null it to
// drive the bootstrap decision.
vi.mock("../services/organization-service", () => ({
  findUserDefaultWorkspace: async () => state.defaultWorkspace,
  findUserFirstOrganizationId: async () =>
    state.memberWithNoVault
      ? "joined-org"
      : (state.defaultWorkspace?.organizationId ?? null),
  ensureUserOrganization: async () => {
    state.bootstraps += 1;
    if (state.memberWithNoVault) {
      return {
        workspace: null,
        organization: { id: "joined-org" },
        created: false,
      };
    }
    return {
      workspace: { id: "boot-proj", organizationId: "boot-org" },
      organization: { id: "boot-org" },
      created: state.bootstrapCreated,
    };
  },
}));

// The person can use the vault they created. These cases are about the
// session's seams, not about access: the default vault helper has its own
// suites for a person who cannot.
vi.mock("../providers/access-check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/access-check")>()),
  canUseVault: async () => true,
  // Nothing is shared with a person who has no vault of their own here.
  roleOf: async () => "member",
}));

import {
  initSession,
  initSessionEnforcer,
  initSessionThrottle,
} from "../providers";
import { authSessionRoutes, initSessionHooks } from "./auth-session";
import type { SessionHooks } from "./auth-session";

initSession({
  getSession: async () => state.session,
});

const app = authSessionRoutes();

beforeEach(() => {
  state.session = null;
  state.dbUser = null;
  state.laterReads = [];
  state.rowAtLock = null;
  state.lastRead = null;
  state.writeErrors = [];
  state.writes = [];
  state.defaultWorkspace = { id: "proj-1", organizationId: "org-1" };
  state.bootstraps = 0;
  state.bootstrapCreated = true;
  state.memberWithNoVault = false;
  state.order = [];
});

afterEach(() => {
  // _hooks is module-global — restore the defaults so later suites in the
  // same worker never inherit a rejecting hook.
  initSessionHooks({});
  initSessionEnforcer(null);
  initSessionThrottle(null);
});

describe("GET /auth/session identity-conflict seam", () => {
  it("links on conflict by default (historical behavior, pins OSS)", async () => {
    state.session = { id: "new-sub", email: "guy@acme.com", name: "Guy" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "old-sub",
    };

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(state.writes).toHaveLength(1);
  });

  it("returns 409 and skips the write when the hook rejects", async () => {
    initSessionHooks({ resolveIdentityConflict: () => () => "reject" });
    state.session = { id: "evil-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "old-sub",
    };

    const res = await app.request("/");
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("different sign-in identity");
    expect(state.writes).toHaveLength(0);
  });

  it("never consults the hook when the sub matches", async () => {
    let consulted = false;
    initSessionHooks({
      resolveIdentityConflict: () => {
        consulted = true;
        return () => "reject";
      },
    });
    state.session = { id: "same-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "same-sub",
    };

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(consulted).toBe(false);
  });

  it("never writes the identity of a row that already has it", async () => {
    // A request that read its identity as current must not point the row
    // back to it: another sign-in may have re-pointed it since the read.
    state.session = { id: "same-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "same-sub",
    };

    expect((await app.request("/")).status).toBe(200);
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0]?.op).toBe("update");
    expect(state.writes[0]?.data).not.toHaveProperty("externalAuthId");
  });

  it("asks about the session before the lock, and decides on the row as the lock finds it", async () => {
    const decidedOn: string[] = [];
    initSessionHooks({
      resolveIdentityConflict: () => {
        state.order.push("decide-session");
        return (existing) => {
          state.order.push("decide-row");
          decidedOn.push(existing.externalAuthId);
          return "link";
        };
      },
    });
    state.session = { id: "new-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "old-sub",
    };
    // Another sign-in re-pointed the row after this request read it.
    state.rowAtLock = { ...state.dbUser, externalAuthId: "newer-sub" };

    expect((await app.request("/")).status).toBe(200);
    expect(decidedOn).toEqual(["newer-sub"]);
    // What the session proves is read with no lock held.
    expect(state.order).toEqual([
      "findUnique",
      "decide-session",
      "lock",
      "read-locked",
      "decide-row",
      "update",
    ]);
    expect(state.writes[0]?.data.externalAuthId).toBe("new-sub");
  });

  it("decides nothing on a row re-pointed to this identity meanwhile", async () => {
    let consulted = false;
    initSessionHooks({
      resolveIdentityConflict: () => () => {
        consulted = true;
        return "reject";
      },
    });
    state.session = { id: "new-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "old-sub",
    };
    state.rowAtLock = { ...state.dbUser, externalAuthId: "new-sub" };

    expect((await app.request("/")).status).toBe(200);
    expect(consulted).toBe(false);
    expect(state.writes).toHaveLength(1);
  });

  it("refuses a row whose email changed after it was read, and writes nothing", async () => {
    let consulted = false;
    initSessionHooks({
      resolveIdentityConflict: () => () => {
        consulted = true;
        return "link";
      },
    });
    state.session = { id: "new-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "old-sub",
    };
    // A directory renamed the person between this request's read and lock.
    state.rowAtLock = { ...state.dbUser, email: "renamed@acme.com" };

    expect((await app.request("/")).status).toBe(409);
    expect(consulted).toBe(false);
    expect(state.writes).toHaveLength(0);
  });

  it("never consults the hook for a brand-new email", async () => {
    let consulted = false;
    initSessionHooks({
      resolveIdentityConflict: () => {
        consulted = true;
        return () => "reject";
      },
    });
    state.session = { id: "new-sub", email: "new@acme.com" };
    state.dbUser = null;

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(consulted).toBe(false);
  });
});

describe("GET /auth/session: the person's name", () => {
  /** What the one write wrote. */
  const written = () => state.writes[0]?.data ?? {};

  it("names a new row after the sign-in", async () => {
    state.session = { id: "sub", email: "alex@example.com", name: "Alex Kim" };

    expect((await app.request("/")).status).toBe(200);
    expect(state.writes[0]?.op).toBe("create");
    expect(written().name).toBe("Alex Kim");
  });

  it("keeps the name the person saved over the sign-in's", async () => {
    state.session = { id: "sub", email: "alex@example.com", name: "Alex Kim" };
    state.dbUser = {
      id: "user-1",
      email: "alex@example.com",
      externalAuthId: "sub",
      name: "Alex",
    };

    expect((await app.request("/")).status).toBe(200);
    expect(written()).not.toHaveProperty("name");
  });

  it("fills in a row a directory made without a name", async () => {
    state.session = { id: "sub", email: "alex@example.com", name: "Alex Kim" };
    state.dbUser = {
      id: "user-1",
      email: "alex@example.com",
      externalAuthId: "placeholder-sub",
      name: null,
    };

    expect((await app.request("/")).status).toBe(200);
    expect(written().name).toBe("Alex Kim");
  });
});

describe("GET /auth/session beforeIdentitySync seam", () => {
  it("runs before anything reads a user row", async () => {
    // Placement is the point. The self-hosted upgrade path uses this hook to
    // decide WHICH row the session belongs to, and it does that by rewriting
    // one — so a lookup that ran first would resolve the pre-adoption world
    // and then provision a second, empty organization beside the real data.
    initSessionHooks({
      beforeIdentitySync: async () => {
        state.order.push("beforeIdentitySync");
      },
    });
    state.session = { id: "ba:sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "ba:sub",
    };

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(state.order).toEqual(["beforeIdentitySync", "findUnique", "update"]);
  });

  it("a failure fails the request instead of provisioning around it", async () => {
    // Deliberately NOT best-effort, unlike ensureSessionMembership. Carrying
    // on would bootstrap a fresh organization for an identity whose real data
    // is still attached to another row — a state no later request could
    // repair. A 500 is retryable; that silent split is not.
    initSessionHooks({
      beforeIdentitySync: async () => {
        throw new Error("adoption failed");
      },
    });
    state.session = { id: "ba:sub", email: "guy@acme.com" };
    state.dbUser = null;
    state.defaultWorkspace = null;

    const res = await app.request("/");
    expect(res.status).toBe(500);
    expect(state.bootstraps).toBe(0);
    expect(state.writes).toHaveLength(0);
  });

  it("the default is a no-op (cloud is unaffected)", async () => {
    state.session = { id: "same-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "same-sub",
    };

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(state.order).toEqual(["findUnique", "update"]);
  });
});

describe("GET /auth/session ensureSessionMembership seam", () => {
  it("calls the hook with the session and the written user, before workspace resolution", async () => {
    const calls: Array<{ sessionId: string; userId: string }> = [];
    initSessionHooks({
      ensureSessionMembership: async (session, user) => {
        calls.push({ sessionId: session.id, userId: user.id });
      },
    });
    state.session = { id: "idp-sub", email: "guy@acme.com", name: "Guy" };
    state.dbUser = null;

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ sessionId: "idp-sub", userId: "user-1" }]);
  });

  it("default hook is a no-op (existing sessions unaffected)", async () => {
    state.session = { id: "same-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "same-sub",
    };

    const res = await app.request("/");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { workspaceId?: string };
    expect(body.workspaceId).toBe("proj-1");
  });
});

describe("GET /auth/session onUserCreated seam", () => {
  type CreatedCall = {
    email: string;
    bootstrappedOrg: boolean;
  };

  const recordCreated = (
    calls: CreatedCall[],
    extra: Partial<SessionHooks> = {},
  ) => {
    initSessionHooks({
      ...extra,
      onUserCreated: (user, _attrs, context) => {
        calls.push({
          email: user.email,
          bootstrappedOrg: context.bootstrappedOrg,
        });
      },
    });
  };

  it("fires with bootstrappedOrg=true on the organic path", async () => {
    const calls: CreatedCall[] = [];
    recordCreated(calls);
    state.session = { id: "new-sub", email: "new@acme.com" };
    state.dbUser = null;
    state.defaultWorkspace = null;

    const res = await app.request("/");
    expect(res.status).toBe(200);
    // The write mock always returns guy@acme.com — the assertion pins that
    // the hook sees the written user, not the session.
    expect(calls).toEqual([{ email: "guy@acme.com", bootstrappedOrg: true }]);
    expect(state.bootstraps).toBe(1);
  });

  it("fires without bootstrap when shouldBootstrapOrg declines", async () => {
    const calls: CreatedCall[] = [];
    recordCreated(calls, { shouldBootstrapOrg: () => false });
    state.session = { id: "new-sub", email: "new@acme.com" };
    state.dbUser = null;
    state.defaultWorkspace = null;

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ email: "guy@acme.com", bootstrappedOrg: false }]);
    expect(state.bootstraps).toBe(0);
  });

  it("fires with bootstrappedOrg=false when a workspace already exists (JIT-membership shape)", async () => {
    const calls: CreatedCall[] = [];
    recordCreated(calls);
    state.session = { id: "idp-sub", email: "new@acme.com" };
    state.dbUser = null;
    // defaultWorkspace stays proj-1: created-without-bootstrap still notifies.

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ email: "guy@acme.com", bootstrappedOrg: false }]);
    expect(state.bootstraps).toBe(0);
  });

  it("does not bootstrap for an existing user by default (pins cloud)", async () => {
    // The identity provider creates no rows of its own, so a user this request
    // did not create already has an organization — bootstrapping again would
    // hand them a second one.
    state.session = { id: "same-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "same-sub",
    };
    state.defaultWorkspace = null;

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(state.bootstraps).toBe(0);
  });

  it("bootstraps an existing user with no organization when the edition opts in", async () => {
    // The self-hosted identity layer creates the user row during sign-in, so
    // by the time this endpoint runs the row always pre-exists. Requiring
    // "this request created it" would mean such a user is NEVER provisioned —
    // and that a signup whose provisioning failed could never be repaired.
    initSessionHooks({ shouldBootstrapOrg: () => true });
    state.session = { id: "ba-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "ba-sub",
    };
    state.defaultWorkspace = null;

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(state.bootstraps).toBe(1);
    await expect(res.json()).resolves.toMatchObject({
      workspaceId: "boot-proj",
    });
  });

  it("never bootstraps twice for a user who already has a workspace", async () => {
    initSessionHooks({ shouldBootstrapOrg: () => true });
    state.session = { id: "ba-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "ba-sub",
    };
    // defaultWorkspace stays proj-1 — the repair must be keyed on the missing
    // organization, not run on every session.

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(state.bootstraps).toBe(0);
  });

  it("does not fire for an existing user", async () => {
    const calls: CreatedCall[] = [];
    recordCreated(calls);
    state.session = { id: "same-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "same-sub",
    };

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
  });
});

describe("GET /auth/session says when it made the person's own organization", () => {
  const RETURNING_KEYS = [
    "email",
    "id",
    "name",
    "organizationId",
    "projectId",
    "workspaceId",
  ];
  const answer = async (path = "/") => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };
  const newPerson = () => {
    state.session = { id: "new-sub", email: "new@acme.com" };
    state.dbUser = null;
    state.defaultWorkspace = null;
  };
  const knownPerson = () => {
    state.session = { id: "same-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "same-sub",
    };
  };

  it("true on the request whose bootstrap made the organization", async () => {
    newPerson();
    const body = await answer();
    expect(body.madeOwnOrganization).toBe(true);
    expect(body.workspaceId).toBe("boot-proj");
    expect(state.bootstraps).toBe(1);
  });

  it("absent for a returning person, whose answer keeps exactly its old fields", async () => {
    knownPerson();
    const body = await answer();
    expect("madeOwnOrganization" in body).toBe(false);
    expect(Object.keys(body).sort()).toEqual(RETURNING_KEYS);
  });

  it("absent when the bootstrap found an organization instead of making one", async () => {
    // Two calls at once for one new person: the one that lost the lock is
    // handed the winner's rows, with created false.
    initSessionHooks({ shouldBootstrapOrg: () => true });
    knownPerson();
    state.defaultWorkspace = null;
    state.bootstrapCreated = false;
    const body = await answer();
    expect(state.bootstraps).toBe(1);
    expect("madeOwnOrganization" in body).toBe(false);
  });

  it("absent for a new person who joins someone else's organization", async () => {
    // The row is new, and a workspace is already theirs (a membership made
    // on the way in): no bootstrap ran, so this is not their own.
    state.session = { id: "new-sub", email: "new@acme.com" };
    state.dbUser = null;
    const body = await answer();
    expect(state.bootstraps).toBe(0);
    expect("madeOwnOrganization" in body).toBe(false);
  });

  it("absent for a new person whose bootstrap the edition declined", async () => {
    initSessionHooks({ shouldBootstrapOrg: () => false });
    newPerson();
    const body = await answer();
    expect(state.bootstraps).toBe(0);
    expect("madeOwnOrganization" in body).toBe(false);
    expect("workspaceId" in body).toBe(false);
  });

  it("a member who joined and has no vault gets no workspace, and reads as in an organization", async () => {
    // Joining makes no vault. The bootstrap finds their organization and
    // makes nothing, and the dashboard opens that organization.
    initSessionHooks({ shouldBootstrapOrg: () => true });
    knownPerson();
    state.defaultWorkspace = null;
    state.memberWithNoVault = true;
    const body = await answer();
    expect(state.bootstraps).toBe(1);
    expect(body).toMatchObject({ id: "user-1", hasOrg: true });
    expect("workspaceId" in body).toBe(false);
    expect("organizationId" in body).toBe(false);
  });

  it("a person in no organization reads as in none", async () => {
    initSessionHooks({ shouldBootstrapOrg: () => false });
    newPerson();
    expect((await answer()).hasOrg).toBe(false);
  });

  it("is never false: a client reads its presence only", async () => {
    knownPerson();
    expect((await answer()).madeOwnOrganization).toBeUndefined();
  });
});

describe("GET /auth/session sessionEnforcer seam", () => {
  it("returns 401 with the denial body when the enforcer rejects (after the user write/JIT, never a 500)", async () => {
    initSessionEnforcer(async () => ({
      error: "Your organization requires single sign-on.",
      code: "sso_required",
    }));
    state.session = { id: "same-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "same-sub",
    };

    const res = await app.request("/");
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe("sso_required");
    expect(body.error).toContain("single sign-on");
    // Placement proof: the user write already ran — enforcement is post-identity,
    // pre-workspace.
    expect(state.writes).toHaveLength(1);
  });

  it("an allowing enforcer leaves the session untouched", async () => {
    const seen: string[] = [];
    initSessionEnforcer(async (_session, user) => {
      seen.push(user.id);
      return null;
    });
    state.session = { id: "same-sub", email: "guy@acme.com" };
    state.dbUser = {
      id: "user-1",
      email: "guy@acme.com",
      externalAuthId: "same-sub",
    };

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(seen).toEqual(["user-1"]);
  });
});

describe("GET /auth/session sessionThrottle seam", () => {
  it("a throttling middleware answers 429 before the session read and every write", async () => {
    initSessionThrottle(async (c) =>
      c.json(
        {
          error: {
            message: "Too many requests. Try again shortly.",
            type: "rate_limit_error",
          },
        },
        429,
      ),
    );
    // A session that WOULD bootstrap: reaching the handler produces a 200 and
    // a user write (the passing test below) — so an empty write log here proves
    // the refusal happened ahead of the handler, not inside it.
    state.session = { id: "sub-1", email: "guy@acme.com" };

    const res = await app.request("/");
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("rate_limit_error");
    // MUTATION-TESTED (placement): move the throttle after the handler's
    // session read and these go non-empty.
    expect(state.order).toEqual([]);
    expect(state.writes).toHaveLength(0);
  });

  it("the default (onprem) throttle is null and requests pass untouched", async () => {
    state.session = { id: "sub-1", email: "guy@acme.com" };

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(state.writes).toHaveLength(1);
  });
});

describe("GET /auth/session: a first sign-in from two tabs at once", () => {
  const clash = () => new PrismaClientKnownRequestError("duplicate", "P2002");
  /** The row the other tab made, found by the read after the clash. */
  const otherTabsRow = {
    id: "user-1",
    email: "new@acme.com",
    externalAuthId: "new-sub",
    name: "New Person",
  };

  /** What the build's hooks are told, per call. */
  const record = () => {
    const seen = { isNewUser: [] as boolean[], created: 0, conflicts: 0 };
    initSessionHooks({
      shouldBootstrapOrg: (_request, { isNewUser }) => {
        seen.isNewUser.push(isNewUser);
        return isNewUser;
      },
      onUserCreated: () => {
        seen.created += 1;
      },
      resolveIdentityConflict: () => () => {
        seen.conflicts += 1;
        return "reject";
      },
    });
    return seen;
  };

  beforeEach(() => {
    state.session = { id: "new-sub", email: "new@acme.com" };
    state.dbUser = null;
    state.defaultWorkspace = null;
  });

  it("the tab whose insert lost writes once more onto the other tab's row, and lands in the organization", async () => {
    const seen = record();
    state.laterReads = [otherTabsRow];
    state.writeErrors = [clash()];
    // The other tab made the organization; this bootstrap finds it.
    state.bootstrapCreated = false;

    const res = await app.request("/");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.workspaceId).toBe("boot-proj");
    expect("madeOwnOrganization" in body).toBe(false);
    expect(state.order).toEqual([
      "findUnique",
      "create",
      "findUnique",
      "update",
    ]);
    // The second write is onto the row it found: the name the other tab
    // saved is kept.
    expect(state.writes[1]?.data).not.toHaveProperty("name");
    // Still a first sign-in, so it asks for the person's organization.
    expect(seen.isNewUser).toEqual([true]);
    expect(state.bootstraps).toBe(1);
    // It did not make the row, so it announces nothing.
    expect(seen.created).toBe(0);
    // The other tab's row has this identity: nothing to decide.
    expect(seen.conflicts).toBe(0);
  });

  it("the second write decides on the row it found: another identity's row is still refused", async () => {
    const seen = record();
    state.laterReads = [{ ...otherTabsRow, externalAuthId: "someone-else" }];
    state.writeErrors = [clash()];

    const res = await app.request("/");
    expect(res.status).toBe(409);
    expect(seen.conflicts).toBe(1);
    expect(state.writes).toHaveLength(1);
  });

  it("a clash with no row under this email is not retried", async () => {
    record();
    state.laterReads = [null];
    state.writeErrors = [clash()];

    const res = await app.request("/");
    expect(res.status).toBe(500);
    expect(state.order).toEqual(["findUnique", "create", "findUnique"]);
  });

  it("a clash on a row this request already read is not retried", async () => {
    record();
    state.dbUser = { ...otherTabsRow };
    state.writeErrors = [clash()];

    const res = await app.request("/");
    expect(res.status).toBe(500);
    expect(state.order).toEqual(["findUnique", "update"]);
  });

  it("any other failure of the first write is not retried", async () => {
    record();
    state.laterReads = [otherTabsRow];
    state.writeErrors = [new Error("connection lost")];

    const res = await app.request("/");
    expect(res.status).toBe(500);
    expect(state.order).toEqual(["findUnique", "create"]);
  });

  it("a second clash is not retried again", async () => {
    record();
    state.laterReads = [otherTabsRow, otherTabsRow];
    state.writeErrors = [clash(), clash()];

    const res = await app.request("/");
    expect(res.status).toBe(500);
    expect(state.writes).toHaveLength(2);
  });
});
