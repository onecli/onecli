import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrganizationHooks } from "../providers/hooks/organization-hooks";

// The shared organization lifecycle. `createOrganization` first checks the
// cap (`organizationMember.count`), then delegates to `bootstrapOrganization`,
// whose first db call is `organization.create`. A stub
// `PrismaClientKnownRequestError` stands in for the real Prisma class — the
// service's `instanceof Prisma.PrismaClientKnownRequestError` check resolves
// against this same stub, so no live Prisma client is needed.
const h = vi.hoisted(() => {
  class PrismaClientKnownRequestError extends Error {
    code: string;
    constructor(message: string, code: string) {
      super(message);
      this.code = code;
      this.name = "PrismaClientKnownRequestError";
    }
  }
  return {
    PrismaClientKnownRequestError,
    state: {
      createError: undefined as unknown,
      ownedOrgs: 0,
      role: "owner",
      ops: [] as string[],
      flushed: [] as unknown[],
      hooks: null as OrganizationHooks | null,
    },
  };
});

vi.mock("@onecli/db", () => {
  const record =
    (op: string, value: unknown = {}) =>
    async () => {
      h.state.ops.push(op);
      return value;
    };
  const tx = {
    auditLog: { deleteMany: record("auditLog.deleteMany") },
    secret: { deleteMany: record("secret.deleteMany") },
    appConfig: { deleteMany: record("appConfig.deleteMany") },
    appConnection: { deleteMany: record("appConnection.deleteMany") },
    invitation: { deleteMany: record("invitation.deleteMany") },
    organizationMember: { deleteMany: record("organizationMember.deleteMany") },
    organization: {
      delete: record("organization.delete"),
      // `bootstrapOrganization` makes the organization inside a transaction.
      create: async () => {
        throw h.state.createError;
      },
    },
  };
  return {
    Prisma: { PrismaClientKnownRequestError: h.PrismaClientKnownRequestError },
    db: {
      organizationMember: {
        count: async () => h.state.ownedOrgs,
        findUnique: async () => ({ role: h.state.role, status: "active" }),
      },
      // `bootstrapOrganization` reads the owner's display name for the
      // workspace name before creating anything.
      user: { findUnique: async () => ({ name: null }) },
      organization: {
        create: async () => {
          throw h.state.createError;
        },
        findUniqueOrThrow: async () => ({
          id: "org-1",
          name: "Org One",
          workspaces: [{ id: "ws-1" }, { id: "ws-2" }],
        }),
      },
      $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
  };
});

vi.mock("./workspace-service", () => ({
  deleteWorkspace: async (id: string) => {
    h.state.ops.push(`deleteWorkspace:${id}`);
  },
}));
// The slot itself is proven in edition-state.test.ts; here only what the
// service does with what it reads, identically in both test lanes.
vi.mock("../providers/hooks/organization-hooks", () => ({
  getOrganizationHooks: () => h.state.hooks,
}));
vi.mock("../lib/gateway-invalidate", () => ({
  flushGatewayCache: async (scope: unknown) => {
    h.state.flushed.push(scope);
  },
}));

import {
  canCreateOrganization,
  createOrganization,
  deleteOrganization,
} from "./organization-lifecycle";
import { ServiceError } from "./errors";

beforeEach(() => {
  h.state.createError = undefined;
  h.state.ownedOrgs = 0;
  h.state.role = "owner";
  h.state.ops = [];
  h.state.flushed = [];
  h.state.hooks = null;
});

describe("createOrganization", () => {
  it("translates a duplicate-name slug collision (P2002) into a friendly CONFLICT", async () => {
    h.state.createError = new h.PrismaClientKnownRequestError(
      "Unique constraint failed on the fields: (`slug`)",
      "P2002",
    );

    try {
      await createOrganization("user-1", "user@example.com", "Acme Inc");
      expect.unreachable("should have thrown a CONFLICT");
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceError);
      const svc = err as ServiceError;
      expect(svc.code).toBe("CONFLICT");
      // Names the org and stays free of the raw Prisma leak.
      expect(svc.message).toContain("Acme Inc");
      expect(svc.message).not.toMatch(/prisma|constraint|P2002/i);
    }
  });

  it("rethrows non-P2002 errors unchanged (no false 'name taken')", async () => {
    const boom = new Error("connection reset");
    h.state.createError = boom;

    await expect(
      createOrganization("user-1", "user@example.com", "Acme Inc"),
    ).rejects.toBe(boom);
  });
});

describe("the organization cap without an edition implementation", () => {
  it("allows the first owned organization", async () => {
    h.state.ownedOrgs = 0;
    expect(await canCreateOrganization("user-1")).toBe(true);
  });

  it("refuses a second one, with a neutral message", async () => {
    h.state.ownedOrgs = 1;
    expect(await canCreateOrganization("user-1")).toBe(false);
    await expect(createOrganization("user-1", "u@example.com")).rejects.toThrow(
      "This deployment allows 1 organization per user (1/1 used).",
    );
  });

  it.each(["0", "1", "5"])(
    "refuses a second create whatever MAX_ORGS_PER_USER says (%s)",
    async (value) => {
      // The private build reads this setting. Shared code does not, so
      // any value leaves the shared rule at one.
      vi.stubEnv("MAX_ORGS_PER_USER", value);
      h.state.ownedOrgs = 1;
      expect(await canCreateOrganization("user-1")).toBe(false);
      await expect(
        createOrganization("user-1", "u@example.com"),
      ).rejects.toThrow("(1/1 used)");
      vi.unstubAllEnvs();
    },
  );

  it("honors a narrower cap from the installed organization hook", async () => {
    const denied = new ServiceError("FORBIDDEN", "No more organizations");
    h.state.ownedOrgs = 0;
    h.state.hooks = {
      assertCanCreateOrganization: async () => {
        throw denied;
      },
      beforeDeleteOrganization: async () => {},
    };
    expect(await canCreateOrganization("user-1")).toBe(false);
    await expect(createOrganization("user-1", "u@example.com")).rejects.toBe(
      denied,
    );
  });

  it("hands the decision to the edition when one is installed", async () => {
    h.state.ownedOrgs = 4;
    const seen: string[] = [];
    h.state.hooks = {
      assertCanCreateOrganization: async (userId) => {
        seen.push(userId);
      },
      beforeDeleteOrganization: async () => {},
    };
    expect(await canCreateOrganization("user-1")).toBe(true);
    expect(seen).toEqual(["user-1"]);
  });

  it("propagates an infra failure instead of reading it as capped", async () => {
    const boom = new Error("db down");
    h.state.hooks = {
      assertCanCreateOrganization: async () => {
        throw boom;
      },
      beforeDeleteOrganization: async () => {},
    };
    await expect(canCreateOrganization("user-1")).rejects.toBe(boom);
  });
});

describe("deleteOrganization", () => {
  it("deletes the workspaces, then the content, and flushes nothing of its own", async () => {
    await deleteOrganization("org-1", "user-1");

    expect(h.state.ops.slice(0, 2)).toEqual([
      "deleteWorkspace:ws-1",
      "deleteWorkspace:ws-2",
    ]);
    expect(h.state.ops.at(-1)).toBe("organization.delete");
    // Each workspace is flushed by `deleteWorkspace` before it is deleted
    // (stubbed here, proven in its own suite). No key is stored as it is,
    // so there is no key to flush after the content is gone.
    expect(h.state.flushed).toEqual([]);
  });

  it("refuses anyone but the owner, before touching anything", async () => {
    h.state.role = "admin";
    await expect(deleteOrganization("org-1", "user-1")).rejects.toThrow(
      "Only the organization owner can delete it",
    );
    expect(h.state.ops).toEqual([]);
  });

  it("stops when the edition's clean-up refuses, leaving nothing half done", async () => {
    const refusal = new ServiceError("FORBIDDEN", "not now");
    h.state.hooks = {
      assertCanCreateOrganization: async () => {},
      beforeDeleteOrganization: async () => {
        throw refusal;
      },
    };
    await expect(deleteOrganization("org-1", "user-1")).rejects.toBe(refusal);
    expect(h.state.ops).toEqual([]);
  });
});
