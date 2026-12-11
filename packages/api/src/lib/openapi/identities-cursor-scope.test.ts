import { OpenAPIHono } from "@hono/zod-openapi";
import { describe, expect, it, vi } from "vitest";
import type { ApiEnv } from "../../types";
import { ServiceError } from "../../services/errors";

vi.hoisted(() => {
  process.env.OAUTH_STATE_SECRET = "cursor-test-secret";
});

const listVaultIdentitiesMock = vi.fn();
const readableIdentityMock = vi.fn();
const listAuthKeysMock = vi.fn();
const listOwnComputersMock = vi.fn();

vi.mock("../../services/identity-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../services/identity-service")>();
  return {
    ...actual,
    listVaultIdentities: (...args: unknown[]) =>
      listVaultIdentitiesMock(...args),
    readableIdentity: (...args: unknown[]) => readableIdentityMock(...args),
    listOwnComputers: (...args: unknown[]) => listOwnComputersMock(...args),
  };
});

vi.mock("../../services/auth-key-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../services/auth-key-service")>();
  return {
    ...actual,
    listAuthKeys: (...args: unknown[]) => listAuthKeysMock(...args),
  };
});

vi.mock("../../middleware/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../middleware/auth")>();
  const passThrough = () => async (_c: unknown, next: () => Promise<void>) => {
    await next();
  };
  return {
    ...actual,
    auth: passThrough,
    personAuth: passThrough,
  };
});

import { registerIdentityRoutes } from "./identities";

const makeIdentityRow = (id: string, createdAt: Date) => ({
  id,
  name: `Identity ${id}`,
  description: null,
  owner: { kind: "vault" as const, vaultId: "vlt_a" },
  disabledAt: null,
  createdAt,
});

const makeComputerRow = (id: string, createdAt: Date) => ({
  id,
  name: `Computer ${id}`,
  description: null,
  owner: { kind: "computer" as const, userId: "usr_a" },
  disabledAt: null,
  createdAt,
});

const makeAuthKeyRow = (id: string, createdAt: Date) => ({
  id,
  name: `Key ${id}`,
  prefix: "oc_auth_test",
  expiresAt: new Date("2027-01-01T00:00:00.000Z"),
  lastUsedAt: null,
  createdAt,
});

const buildApp = (userId = "usr_a") => {
  const app = new OpenAPIHono<ApiEnv>();
  app.use("*", async (c, next) => {
    c.set("auth", {
      userId,
      userEmail: `${userId}@example.com`,
      organizationId: "org_1",
      role: "admin",
      isSystemAdmin: false,
      keyId: null,
      workspaceId: null,
      workspaceIds: null,
    } as unknown as ApiEnv["Variables"]["auth"]);
    await next();
  });
  app.onError((err, c) => {
    if (err instanceof ServiceError && err.code === "BAD_REQUEST") {
      return c.json(
        { error: { code: "bad_request", message: err.message } },
        400,
      );
    }
    throw err;
  });
  registerIdentityRoutes(app);
  return app;
};

describe("v2 identity list cursor scoping", () => {
  const t1 = new Date("2026-12-01T00:00:00.000Z");
  const t2 = new Date("2026-12-02T00:00:00.000Z");

  it("rejects a vault-identities cursor replayed against a different vault", async () => {
    listVaultIdentitiesMock.mockResolvedValue([
      makeIdentityRow("idt_1", t1),
      makeIdentityRow("idt_2", t2),
    ]);
    const app = buildApp();

    const first = await app.request("/vaults/vlt_a/identities?limit=1");
    expect(first.status).toBe(200);
    const { nextCursor } = (await first.json()) as {
      nextCursor: string | null;
    };
    expect(nextCursor).toBeTruthy();

    const crossVault = await app.request(
      `/vaults/vlt_b/identities?limit=1&cursor=${encodeURIComponent(nextCursor!)}`,
    );
    expect(crossVault.status).toBe(400);
  });

  it("rejects an auth-keys cursor replayed against a different identity", async () => {
    readableIdentityMock.mockImplementation(async (_auth, id: string) => ({
      id,
      name: `Identity ${id}`,
      owner: { kind: "vault", vaultId: "vlt_a" },
    }));
    listAuthKeysMock.mockResolvedValue([
      makeAuthKeyRow("aky_1", t1),
      makeAuthKeyRow("aky_2", t2),
    ]);
    const app = buildApp();

    const first = await app.request("/identities/idt_a/auth-keys?limit=1");
    expect(first.status).toBe(200);
    const { nextCursor } = (await first.json()) as {
      nextCursor: string | null;
    };
    expect(nextCursor).toBeTruthy();

    const crossIdentity = await app.request(
      `/identities/idt_b/auth-keys?limit=1&cursor=${encodeURIComponent(nextCursor!)}`,
    );
    expect(crossIdentity.status).toBe(400);
  });

  it("rejects a computers cursor replayed by a different user", async () => {
    listOwnComputersMock.mockResolvedValue([
      makeComputerRow("cmp_1", t1),
      makeComputerRow("cmp_2", t2),
    ]);
    const appA = buildApp("usr_a");
    const appB = buildApp("usr_b");

    const first = await appA.request("/computers?limit=1");
    expect(first.status).toBe(200);
    const { nextCursor } = (await first.json()) as {
      nextCursor: string | null;
    };
    expect(nextCursor).toBeTruthy();

    const crossUser = await appB.request(
      `/computers?limit=1&cursor=${encodeURIComponent(nextCursor!)}`,
    );
    expect(crossUser.status).toBe(400);
  });
});
