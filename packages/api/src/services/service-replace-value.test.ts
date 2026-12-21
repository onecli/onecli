import { beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "./errors";

// replaceServiceValue: the owner handed to updateSecret is the key's own row,
// never a stand-in; a key the caller cannot reach never reaches updateSecret;
// refusals use fixed words, never the value.

const PLANTED = "PLANTED-replace-unit-do-not-leak";

const state = vi.hoisted(() => ({
  /** Rows by id, as findService's fenced read sees them. */
  secrets: new Map<string, Record<string, unknown>>(),
  updateCalls: [] as unknown[][],
  updateError: null as Error | null,
  canUse: true,
  /** What `assertMaySetSource` was asked, and what it throws. */
  sourceChecks: [] as unknown[][],
  sourceError: null as Error | null,
}));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    secret: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const row = state.secrets.get(String(where.id));
        if (!row) return null;
        // findService's fence: vault keys of the caller's organization only.
        if (where.scope === "workspace" && row.scope !== "workspace")
          return null;
        const ws = where.workspace as { organizationId?: string } | undefined;
        if (ws && row.organizationIdOfVault !== ws.organizationId) return null;
        if (
          where.workspaceId !== undefined &&
          where.workspaceId !== row.workspaceId
        )
          return null;
        return row;
      },
    },
    appConnection: { findFirst: async () => null },
  },
}));

vi.mock("./vault-service", () => ({
  assertVaultAccess: async () => {
    if (!state.canUse) throw new ServiceError("FORBIDDEN", "no");
  },
}));

vi.mock("./secret-service", () => ({
  buildSecretCreate: vi.fn(),
  updateSecret: async (...args: unknown[]) => {
    state.updateCalls.push(args);
    if (state.updateError) throw state.updateError;
  },
}));

vi.mock(import("./key-source-service"), async (actual) => ({
  ...(await actual()),
  assertMaySetSource: async (...args: unknown[]) => {
    state.sourceChecks.push(args);
    if (state.sourceError) throw state.sourceError;
  },
}));

const { replaceServiceValue } = await import("./service-service");

const caller = { userId: "u1", organizationId: "org-1" } as Parameters<
  typeof replaceServiceValue
>[0];

const key = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  scope: "workspace",
  workspaceId: "vault-a",
  organizationIdOfVault: "org-1",
  valueSource: "inline",
  injectionConfig: { headerName: "x-key", valueFormat: "{value}" },
  ...extra,
});

const refusal = async (p: Promise<unknown>) => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ServiceError);
  return error as ServiceError;
};

const SOURCE = {
  provider: "onepassword" as const,
  ref: "op://Eng/Stripe/credential",
};

describe("replaceServiceValue", () => {
  beforeEach(() => {
    state.secrets.clear();
    state.updateCalls = [];
    state.updateError = null;
    state.canUse = true;
    state.sourceChecks = [];
    state.sourceError = null;
  });

  it("hands updateSecret the key's own vault, the value, who and the version read", async () => {
    state.secrets.set("k1", key("k1"));
    expect(
      await replaceServiceValue(caller, "k1", { value: PLANTED }, 4),
    ).toEqual({
      vaultId: "vault-a",
      fromVersion: 4,
      version: 5,
    });
    expect(state.updateCalls).toEqual([
      [
        { workspaceId: "vault-a" },
        "k1",
        { value: PLANTED },
        { userId: "u1", ifVersion: 4 },
      ],
    ]);
    // A pasted value is for whoever may use the vault.
    expect(state.sourceChecks).toEqual([]);
  });

  it("a source is checked against the key's own vault before anything is written", async () => {
    state.secrets.set("k1", key("k1"));
    await replaceServiceValue(caller, "k1", { source: SOURCE }, 2);
    expect(state.sourceChecks).toEqual([[caller, "vault-a", "onepassword"]]);
    expect(state.updateCalls).toEqual([
      [
        { workspaceId: "vault-a" },
        "k1",
        { source: SOURCE },
        { userId: "u1", ifVersion: 2 },
      ],
    ]);
  });

  it("a refused source writes nothing", async () => {
    state.secrets.set("k1", key("k1"));
    state.sourceError = new ServiceError("FORBIDDEN", "manage");
    expect(
      (await refusal(replaceServiceValue(caller, "k1", { source: SOURCE }, 2)))
        .code,
    ).toBe("FORBIDDEN");
    expect(state.updateCalls).toEqual([]);
  });

  it("a key read from a source can be given a pasted value", async () => {
    state.secrets.set("op", key("op", { valueSource: "onepassword" }));
    await replaceServiceValue(caller, "op", { value: PLANTED }, 3);
    expect(state.updateCalls).toHaveLength(1);
  });

  it("answers 404 for a foreign, org-level or unusable key", async () => {
    state.secrets.set(
      "other",
      key("other", { organizationIdOfVault: "org-2" }),
    );
    state.secrets.set(
      "orgkey",
      key("orgkey", { scope: "organization", workspaceId: null }),
    );
    state.secrets.set("locked", key("locked"));
    for (const id of ["other", "orgkey", "missing"]) {
      expect(
        (await refusal(replaceServiceValue(caller, id, { value: PLANTED }, 1)))
          .code,
      ).toBe("NOT_FOUND");
    }
    state.canUse = false;
    expect(
      (
        await refusal(
          replaceServiceValue(caller, "locked", { value: PLANTED }, 1),
        )
      ).code,
    ).toBe("NOT_FOUND");
    expect(state.updateCalls).toEqual([]);
  });

  it("refuses a path key's unsafe value, in words that never quote it", async () => {
    state.secrets.set(
      "path",
      key("path", { injectionConfig: { pathTemplate: "/v1/{value}" } }),
    );
    const error = await refusal(
      replaceServiceValue(caller, "path", { value: `${PLANTED}/x` }, 1),
    );
    expect(error.code).toBe("UNPROCESSABLE");
    expect(error.message).not.toContain(PLANTED);
    expect(state.updateCalls).toEqual([]);
  });

  it("a blank value is 422 with fixed words, and a conflict stays 409", async () => {
    state.secrets.set("k1", key("k1"));
    state.updateError = new ServiceError(
      "BAD_REQUEST",
      "Secret value is required",
    );
    const blank = await refusal(
      replaceServiceValue(caller, "k1", { value: "  " }, 1),
    );
    expect([blank.code, blank.message]).toEqual([
      "UNPROCESSABLE",
      "Enter a value.",
    ]);
    state.updateError = new ServiceError("CONFLICT", "changed");
    expect(
      (await refusal(replaceServiceValue(caller, "k1", { value: PLANTED }, 1)))
        .code,
    ).toBe("CONFLICT");
  });
});
