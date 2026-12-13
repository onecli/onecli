import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  auditRows: [] as Record<string, unknown>[],
}));

vi.mock("@onecli/db", async () => ({
  Prisma: { JsonNull: null },
  db: {
    $executeRaw: (await import("../testing/audit-raw-mock")).auditRawAsCreate(
      async ({ data }) => {
        state.auditRows.push(data);
      },
    ),
  },
}));

import { initEmailVouch, resolveIdentityConflict } from "./identity-conflict";
import type { SessionUser } from "../providers/types";

const existing = {
  id: "user-1",
  email: "guy@acme.com",
  externalAuthId: "old-sub",
};

beforeEach(() => {
  state.auditRows = [];
});

afterEach(() => initEmailVouch(null));

describe("resolveIdentityConflict", () => {
  it("links a Google-federated session even without a verified-email claim", async () => {
    await expect(
      resolveIdentityConflict(existing, {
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
      resolveIdentityConflict(existing, {
        id: "new-sub",
        email: "guy@acme.com",
        emailVerified: true,
        federatedProvider: null,
      }),
    ).resolves.toBe("link");
  });

  it("rejects a native session without a verified email", async () => {
    await expect(
      resolveIdentityConflict(existing, {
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
      resolveIdentityConflict(existing, {
        id: "new-sub",
        email: "guy@acme.com",
      }),
    ).resolves.toBe("reject");
  });

  it("without a vouch from the build, an unverified federated session is rejected", async () => {
    await expect(
      resolveIdentityConflict(existing, {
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
    await expect(resolveIdentityConflict(existing, session)).resolves.toBe(
      "link",
    );
    expect(asked).toEqual([session]);
  });

  it("rejects an unverified session the build does not vouch for", async () => {
    initEmailVouch(async () => false);
    await expect(
      resolveIdentityConflict(existing, {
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
      resolveIdentityConflict(existing, {
        id: "new-sub",
        email: "guy@acme.com",
        emailVerified: true,
      }),
    ).resolves.toBe("link");
    await expect(
      resolveIdentityConflict(existing, {
        id: "new-sub",
        email: "guy@acme.com",
        federatedProvider: "Google",
      }),
    ).resolves.toBe("link");
    expect(vouch).not.toHaveBeenCalled();
  });

  it("records forensics metadata on both outcomes", async () => {
    await resolveIdentityConflict(existing, {
      id: "new-sub",
      email: "guy@acme.com",
      federatedProvider: "Google",
    });
    await resolveIdentityConflict(existing, {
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
});
