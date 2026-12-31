import { beforeEach, describe, expect, it, vi } from "vitest";

await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(true);
});

interface WriteData {
  appConfigId?: string | null;
  [key: string]: unknown;
}

const store = vi.hoisted(() => ({
  createData: null as WriteData | null,
  updateData: null as WriteData | null,
  updateManyArgs: null as { where: unknown; data: WriteData } | null,
  existingProvider: "prov",
  existingLabel: "old" as string | null,
  existingMetadata: null as Record<string, unknown> | null,
  existingCredentials: undefined as string | undefined,
  findFirstWhere: null as unknown,
}));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    // Every workspace here is org-1's (the ciphertext owner lookup).
    workspace: { findUnique: async () => ({ organizationId: "org-1" }) },
    // A vault with no access record: the row alone is written, which is
    // what these tests read. The default permission has its own pg tests.
    accessProfileVault: { findUnique: async () => null },
    appConnection: {
      create: async ({ data }: { data: WriteData }) => {
        store.createData = data;
        return { id: "new-conn", provider: data.provider, status: "connected" };
      },
      findFirst: async (args?: { where?: unknown }) => {
        store.findFirstWhere = args?.where ?? null;
        return {
          id: "conn-1",
          workspaceId: "p-1",
          organizationId: null,
          label: store.existingLabel,
          provider: store.existingProvider,
          metadata: store.existingMetadata,
          credentials: store.existingCredentials,
        };
      },
      update: async ({ data }: { data: WriteData }) => {
        store.updateData = data;
        return { id: "conn-1", provider: "prov", status: "connected" };
      },
      updateMany: async (args: { where: unknown; data: WriteData }) => {
        store.updateManyArgs = args;
        return { count: 1 };
      },
    },
  },
}));

vi.mock("../providers", () => ({
  getCrypto: () => ({
    encrypt: async (s: string) => `enc:${s}`,
    decrypt: async (s: string) => s.slice(4),
  }),
}));

import {
  connectionHoldsKeyId,
  createConnection,
  reconnectConnection,
  linkConnectionToAppConfig,
} from "./connection-service";

beforeEach(() => {
  store.createData = null;
  store.updateData = null;
  store.updateManyArgs = null;
  store.existingProvider = "prov";
  store.existingLabel = "old";
  store.existingMetadata = null;
  store.existingCredentials = undefined;
  store.findFirstWhere = null;
});

describe("whether a connection holds a key, by its public id", () => {
  // AWS's documented example key ids, built in parts.
  const FIRST = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
  const OTHER = ["AKIA", "I44QH8DHB", "EXAMPLE"].join("");
  const stored = (accessKeyId: string) =>
    `enc:${JSON.stringify({ accessKeyId, secretAccessKey: "not-a-real-secret" })}`;

  it("is true for the key it holds and false for another", async () => {
    store.existingCredentials = stored(FIRST);
    expect(
      await connectionHoldsKeyId({ workspaceId: "p-1" }, "conn-1", FIRST),
    ).toBe(true);
    expect(
      await connectionHoldsKeyId({ workspaceId: "p-1" }, "conn-1", OTHER),
    ).toBe(false);
  });

  it("looks only inside the scope it is given", async () => {
    store.existingCredentials = stored(FIRST);
    await connectionHoldsKeyId({ workspaceId: "p-1" }, "conn-1", FIRST);
    expect(store.findFirstWhere).toEqual({
      id: "conn-1",
      workspaceId: "p-1",
      deletedAt: null,
    });
    await connectionHoldsKeyId({ organizationId: "org-1" }, "conn-1", FIRST);
    expect(store.findFirstWhere).toEqual({
      id: "conn-1",
      organizationId: "org-1",
      scope: "organization",
      deletedAt: null,
    });
  });

  it("is false for a connection it cannot read, so nothing is replaced unchecked", async () => {
    store.existingCredentials = undefined;
    expect(
      await connectionHoldsKeyId({ workspaceId: "p-1" }, "conn-1", FIRST),
    ).toBe(false);
    store.existingCredentials = "enc:not json";
    expect(
      await connectionHoldsKeyId({ workspaceId: "p-1" }, "conn-1", FIRST),
    ).toBe(false);
    store.existingCredentials = `enc:${JSON.stringify([FIRST])}`;
    expect(
      await connectionHoldsKeyId({ workspaceId: "p-1" }, "conn-1", FIRST),
    ).toBe(false);
  });
});

describe("reconnect label: renames survive, identities follow the account", () => {
  it("signing into a DIFFERENT account replaces a provider-derived label", async () => {
    store.existingLabel = "alice@corp.test";
    store.existingMetadata = { email: "alice@corp.test" };
    await reconnectConnection(
      { workspaceId: "p-1" },
      "conn-1",
      { t: 1 },
      { metadata: { email: "bob@corp.test" }, appConfigId: undefined },
    );
    expect(store.updateData).toHaveProperty("label", "bob@corp.test");
  });

  it("a name the user chose survives a reconnect", async () => {
    store.existingLabel = "Work mail";
    store.existingMetadata = { email: "alice@corp.test" };
    await reconnectConnection(
      { workspaceId: "p-1" },
      "conn-1",
      { t: 1 },
      { metadata: { email: "alice@corp.test" }, appConfigId: undefined },
    );
    expect(store.updateData).toHaveProperty("label", "Work mail");
  });

  it("a reconnect that names no account keeps the label", async () => {
    store.existingLabel = "alice@corp.test";
    await reconnectConnection(
      { workspaceId: "p-1" },
      "conn-1",
      { t: 1 },
      { appConfigId: undefined },
    );
    expect(store.updateData).toHaveProperty("label", "alice@corp.test");
  });

  it("a name told apart by its tenant host survives signing in again", async () => {
    store.existingProvider = "zendesk";
    store.existingLabel = "alice@corp.test (acme.zendesk.com)";
    store.existingMetadata = {
      username: "alice@corp.test",
      bound_host: "acme.zendesk.com",
    };
    await reconnectConnection(
      { workspaceId: "p-1" },
      "conn-1",
      { instance_host: "acme.zendesk.com" },
      { metadata: { username: "alice@corp.test" }, appConfigId: undefined },
    );
    expect(store.updateData).toHaveProperty(
      "label",
      "alice@corp.test (acme.zendesk.com)",
    );
  });
});

describe("bound_host is recorded from the gated credential field", () => {
  it("create: every host-bound provider gets metadata.bound_host", async () => {
    for (const [provider, creds, host] of [
      [
        "salesforce",
        { instance_host: "acme.my.salesforce.com" },
        "acme.my.salesforce.com",
      ],
      [
        "snowflake",
        { host: "https://Acme-Prod.snowflakecomputing.com/" },
        "acme-prod.snowflakecomputing.com",
      ],
      ["jfrog-artifactory", { subdomain: "acme.jfrog.io" }, "acme.jfrog.io"],
    ] as const) {
      await createConnection({ workspaceId: "p-1" }, provider, creds, {
        metadata: { name: "x" },
      });
      expect(store.createData?.metadata).toEqual({
        name: "x",
        bound_host: host,
      });
    }
  });

  it("create: a caller cannot plant a bound_host the credential does not back", async () => {
    await createConnection(
      { workspaceId: "p-1" },
      "snowflake",
      { host: "acme.snowflakecomputing.com" },
      { metadata: { bound_host: "evil.snowflakecomputing.com" } },
    );
    expect(store.createData?.metadata).toEqual({
      bound_host: "acme.snowflakecomputing.com",
    });
    // No backing credential at all: the planted key is dropped, not kept.
    await createConnection(
      { workspaceId: "p-1" },
      "github",
      { access_token: "t" },
      { metadata: { name: "x", bound_host: "evil.snowflakecomputing.com" } },
    );
    expect(store.createData?.metadata).toEqual({ name: "x" });
  });

  it("create: out-of-zone or unknown providers record nothing", async () => {
    await createConnection(
      { workspaceId: "p-1" },
      "snowflake",
      { host: "evil.test" },
      { metadata: { name: "x" } },
    );
    expect(store.createData?.metadata).toEqual({ name: "x" });
    await createConnection(
      { workspaceId: "p-1" },
      "github",
      { host: "acme.snowflakecomputing.com" },
      { metadata: { name: "x" } },
    );
    expect(store.createData?.metadata).toEqual({ name: "x" });
  });

  it("reconnect: a re-auth re-derives it from the stored provider", async () => {
    store.existingProvider = "salesforce";
    await reconnectConnection(
      { workspaceId: "p-1" },
      "conn-1",
      { instance_host: "other.my.salesforce.com" },
      { metadata: { username: "u" }, appConfigId: undefined },
    );
    expect(store.updateData?.metadata).toEqual({
      username: "u",
      bound_host: "other.my.salesforce.com",
    });
  });

  it("reconnect: sending no metadata leaves what is there", async () => {
    store.existingProvider = "salesforce";
    await reconnectConnection(
      { workspaceId: "p-1" },
      "conn-1",
      { instance_host: "acme.my.salesforce.com" },
      { appConfigId: undefined },
    );
    expect(store.updateData?.metadata).toBeUndefined();
  });
});

describe("a reconnect is a new sign-in", () => {
  it("clears the needs-reconnect flag and moves the account version", async () => {
    await reconnectConnection(
      { workspaceId: "p-1" },
      "conn-1",
      { access_token: "fresh", refresh_token: "rt" },
      { appConfigId: undefined },
    );
    expect(store.updateData).toMatchObject({
      reauthRequiredAt: null,
      accountVersion: { increment: 1 },
    });
  });
});

describe("createConnection persists provenance", () => {
  it("writes the appConfigId when provided", async () => {
    await createConnection(
      { workspaceId: "p-1" },
      "prov",
      { token: "t" },
      {
        appConfigId: "cfg-1",
      },
    );
    expect(store.createData?.appConfigId).toBe("cfg-1");
  });

  it("writes null when no appConfigId is given (env / no-config mint)", async () => {
    await createConnection({ workspaceId: "p-1" }, "prov", { token: "t" });
    expect(store.createData?.appConfigId).toBeNull();
  });
});

describe("reconnectConnection records what minted the new credential", () => {
  it("writes the appConfigId when a re-mint passes it", async () => {
    await reconnectConnection(
      { workspaceId: "p-1" },
      "conn-1",
      { token: "t" },
      {
        appConfigId: "cfg-2",
      },
    );
    expect(store.updateData?.appConfigId).toBe("cfg-2");
  });

  it("clears the link when a re-mint passes appConfigId: undefined", async () => {
    await reconnectConnection(
      { workspaceId: "p-1" },
      "conn-1",
      { token: "t" },
      {
        appConfigId: undefined,
      },
    );
    expect(store.updateData?.appConfigId).toBeNull();
  });
});

describe("linkConnectionToAppConfig", () => {
  it("writes the appConfigId under a scope-guarded where (credentials-import provenance)", async () => {
    await linkConnectionToAppConfig({ workspaceId: "p-1" }, "conn-1", "cfg-9");
    expect(store.updateManyArgs?.data).toEqual({ appConfigId: "cfg-9" });
    expect(store.updateManyArgs?.where).toMatchObject({
      id: "conn-1",
      workspaceId: "p-1",
    });
  });

  it("scopes org links by organization + scope", async () => {
    await linkConnectionToAppConfig(
      { organizationId: "org-1" },
      "conn-2",
      "cfg-3",
    );
    expect(store.updateManyArgs?.where).toMatchObject({
      id: "conn-2",
      organizationId: "org-1",
      scope: "organization",
    });
  });
});
