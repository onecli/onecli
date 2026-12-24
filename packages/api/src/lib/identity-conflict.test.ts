import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  auditRows: [] as Record<string, unknown>[],
  /** The where of each auditLog.findFirst, and what it answers. */
  lookups: [] as unknown[],
  changedSince: false,
}));

vi.mock("@onecli/db", () => ({ Prisma: { JsonNull: null } }));

import { initEmailVouch, resolveIdentityConflict } from "./identity-conflict";
import type { Prisma } from "@onecli/db";
import type { SessionUser } from "../providers/types";
import { auditRawAsCreate } from "../testing/audit-raw-mock";

/** The re-point's transaction: the stale check and the audit row use it. */
const tx = {
  auditLog: {
    findFirst: async (args: { where: unknown }) => {
      state.lookups.push(args.where);
      return state.changedSince ? { id: "audit-1" } : null;
    },
  },
  $executeRaw: auditRawAsCreate(async ({ data }) => {
    state.auditRows.push(data);
  }),
} as unknown as Prisma.TransactionClient;

const existing = {
  id: "user-1",
  email: "guy@acme.com",
  externalAuthId: "old-sub",
};

/** The guard, both steps: the session, then that row in that transaction. */
const decide = async (session: SessionUser) =>
  (await resolveIdentityConflict(session))(existing, tx);

beforeEach(() => {
  state.auditRows = [];
  state.lookups = [];
  state.changedSince = false;
});

afterEach(() => initEmailVouch(null));

describe("resolveIdentityConflict", () => {
  it("links a Google-federated session even without a verified-email claim", async () => {
    await expect(
      decide({
        id: "new-sub",
        email: "guy@acme.com",
        federatedProvider: "Google",
      }),
    ).resolves.toBe("link");
    expect(state.auditRows[0]).toMatchObject({
      resource: "auth",
      status: "success",
    });
  });

  it("links a native session whose email was verified (email-OTP)", async () => {
    await expect(
      decide({
        id: "new-sub",
        email: "guy@acme.com",
        emailVerified: true,
        federatedProvider: null,
      }),
    ).resolves.toBe("link");
  });

  it("rejects a native session without a verified email", async () => {
    await expect(
      decide({
        id: "new-sub",
        email: "guy@acme.com",
        emailVerified: false,
        federatedProvider: null,
      }),
    ).resolves.toBe("reject");
    expect(state.auditRows[0]).toMatchObject({
      resource: "auth",
      status: "failure",
    });
  });

  it("rejects a session with no identity metadata at all", async () => {
    await expect(
      decide({
        id: "new-sub",
        email: "guy@acme.com",
      }),
    ).resolves.toBe("reject");
  });

  it("without a vouch from the build, an unverified federated session is rejected", async () => {
    await expect(
      decide({
        id: "new-sub",
        email: "guy@acme.com",
        emailVerified: false,
        federatedProvider: "org-a1b2c3d4e5f6",
        identityProviders: ["org-a1b2c3d4e5f6"],
      }),
    ).resolves.toBe("reject");
  });

  it("links an unverified session the build vouches for, and asks with the session", async () => {
    const asked: SessionUser[] = [];
    initEmailVouch(async (session) => {
      asked.push(session);
      return true;
    });
    const session = {
      id: "new-sub",
      email: "guy@acme.com",
      emailVerified: false,
      federatedProvider: "SomethingElse",
      identityProviders: ["SomethingElse", "org-a1b2c3d4e5f6"],
    };
    await expect(decide(session)).resolves.toBe("link");
    expect(asked).toEqual([session]);
  });

  it("asks the build before the row is locked, and reads the row's audit only after", async () => {
    const asked: SessionUser[] = [];
    initEmailVouch(async (session) => {
      asked.push(session);
      return true;
    });
    const decideOnRow = await resolveIdentityConflict({
      id: "new-sub",
      email: "guy@acme.com",
      emailVerified: false,
      authenticatedAt: new Date("2026-12-21T10:00:00Z"),
    });
    expect(asked).toHaveLength(1);
    expect(state.lookups).toEqual([]);
    expect(state.auditRows).toEqual([]);

    await expect(decideOnRow(existing, tx)).resolves.toBe("link");
    expect(asked).toHaveLength(1);
    expect(state.lookups).toHaveLength(1);
    expect(state.auditRows).toHaveLength(1);
  });

  it("rejects an unverified session the build does not vouch for", async () => {
    initEmailVouch(async () => false);
    await expect(
      decide({
        id: "new-sub",
        email: "guy@acme.com",
        emailVerified: false,
        federatedProvider: "org-a1b2c3d4e5f6",
        identityProviders: ["org-a1b2c3d4e5f6"],
      }),
    ).resolves.toBe("reject");
  });

  it("never asks the build when the session already proves its email", async () => {
    const vouch = vi.fn(async () => false);
    initEmailVouch(vouch);
    await expect(
      decide({
        id: "new-sub",
        email: "guy@acme.com",
        emailVerified: true,
      }),
    ).resolves.toBe("link");
    await expect(
      decide({
        id: "new-sub",
        email: "guy@acme.com",
        federatedProvider: "Google",
      }),
    ).resolves.toBe("link");
    expect(vouch).not.toHaveBeenCalled();
  });

  it("records forensics metadata on both outcomes", async () => {
    await decide({
      id: "new-sub",
      email: "guy@acme.com",
      federatedProvider: "Google",
    });
    await decide({
      id: "evil-sub",
      email: "guy@acme.com",
    });

    expect(state.auditRows).toHaveLength(2);
    expect(state.auditRows[0]).toMatchObject({
      userId: "user-1",
      userEmail: "guy@acme.com",
      action: "update",
      metadata: {
        decision: "link",
        federatedProvider: "Google",
        sessionSub: "new-sub",
        previousExternalAuthId: "old-sub",
      },
    });
    expect(state.auditRows[1]).toMatchObject({
      status: "failure",
      metadata: {
        decision: "reject",
        sessionSub: "evil-sub",
        previousExternalAuthId: "old-sub",
      },
    });
  });

  describe("a session that signed in before the account's last identity change", () => {
    const signedInAt = new Date("2026-12-21T10:00:00Z");
    const proven = {
      id: "new-sub",
      email: "guy@acme.com",
      emailVerified: true,
      authenticatedAt: signedInAt,
    };

    it("is rejected and audited with the reason", async () => {
      state.changedSince = true;
      await expect(decide(proven)).resolves.toBe("reject");
      expect(state.auditRows[0]).toMatchObject({
        status: "failure",
        metadata: {
          decision: "reject",
          reason: "signed-in-before-identity-change",
          sessionSub: "new-sub",
          previousExternalAuthId: "old-sub",
        },
      });
    });

    it("asks only about this user's successful sign-in changes after it signed in", async () => {
      await decide(proven);
      expect(state.lookups).toEqual([
        {
          userId: "user-1",
          resource: "auth",
          status: "success",
          createdAt: { gt: signedInAt },
        },
      ]);
    });

    it("links when nothing changed since it signed in", async () => {
      await expect(decide(proven)).resolves.toBe("link");
      expect(state.auditRows[0]?.metadata).not.toHaveProperty("reason");
    });

    it("is not looked up for a session with no sign-in time", async () => {
      state.changedSince = true;
      await expect(decide({ ...proven, authenticatedAt: null })).resolves.toBe(
        "link",
      );
      expect(state.lookups).toEqual([]);
    });
  });
});
