import { beforeAll, describe, expect, it, vi } from "vitest";

// A key's version history keeps the key's non-secret config, and a restore
// writes it back. The transaction is a stand-in: what is proven is which
// columns a restore writes, not Postgres.

vi.mock("@onecli/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@onecli/db")>()),
  db: {},
}));

import { CAN_SEAL } from "../testing/crypto-stand-in";
import { initCrypto } from "../providers";
import {
  restoreVersionInTx,
  versionConfigOf,
  type VersionConfig,
} from "./service-version-service";

const REF = "keeper://AAAAAAAAAAAAAAAAAAAAAA/field/password";
const INJECT = { headerName: "Authorization", valueFormat: "Bearer {value}" };

const config = (
  more: Partial<VersionConfig> = {},
): Record<string, unknown> => ({
  valueSource: "inline",
  opRef: null,
  keepersecurityRef: null,
  hostPattern: "api.example.com",
  pathPattern: null,
  injectionConfig: INJECT,
  ...more,
});

/** A transaction holding one stored version, recording what is written. */
const transaction = (stored: {
  config: Record<string, unknown>;
  encryptedValue: string | null;
}) => {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ current_version: 3 }]),
    workspace: {
      findUnique: vi.fn().mockResolvedValue({ organizationId: "org1" }),
    },
    serviceVersion: {
      findFirst: vi.fn().mockResolvedValue({
        id: "ver-1",
        createdAt: new Date("2026-12-01T00:00:00Z"),
        ...stored,
      }),
      create: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    secret: { update: vi.fn().mockResolvedValue({}) },
  };
  return tx;
};

const restore = (tx: ReturnType<typeof transaction>) =>
  restoreVersionInTx(
    tx as never,
    {
      secretId: "sec-1",
      organizationId: "org1",
      scope: { workspaceId: "v1" },
    },
    1,
    "user-1",
  );

/** The data the restore wrote to the key's own row. */
const writtenToKey = (tx: ReturnType<typeof transaction>) =>
  tx.secret.update.mock.calls[0]?.[0].data;

beforeAll(() => {
  initCrypto({
    ...CAN_SEAL,
    encrypt: async (plaintext: string) => `enc:${plaintext}`,
    decrypt: async (stored: string) => stored.slice(4),
  });
});

describe("a version's config", () => {
  it("holds a Keeper reference as written", () => {
    expect(
      versionConfigOf({
        valueSource: "keepersecurity",
        keepersecurityRef: REF,
        hostPattern: "api.example.com",
        injectionConfig: INJECT,
      }),
    ).toMatchObject({
      valueSource: "keepersecurity",
      keepersecurityRef: REF,
      opRef: null,
    });
  });

  it("holds none when the key has none", () => {
    expect(
      versionConfigOf({ hostPattern: "api.example.com" }).keepersecurityRef,
    ).toBeNull();
  });
});

describe("restoring a version", () => {
  it("puts a Keeper reference back, and keeps no value for it", async () => {
    const tx = transaction({
      config: config({ valueSource: "keepersecurity", keepersecurityRef: REF }),
      encryptedValue: null,
    });
    await restore(tx);
    expect(writtenToKey(tx)).toMatchObject({
      valueSource: "keepersecurity",
      keepersecurityRef: REF,
      encryptedValue: null,
      opRef: null,
    });
  });

  it("writes the reference into the version it makes, so a later restore finds it", async () => {
    const tx = transaction({
      config: config({ valueSource: "keepersecurity", keepersecurityRef: REF }),
      encryptedValue: null,
    });
    await restore(tx);
    expect(
      tx.serviceVersion.create.mock.calls[0]?.[0].data.config,
    ).toMatchObject({ valueSource: "keepersecurity", keepersecurityRef: REF });
  });

  it("clears the Keeper reference when an inline version comes back", async () => {
    const tx = transaction({
      config: config(),
      encryptedValue: "enc:plain-value",
    });
    await restore(tx);
    expect(writtenToKey(tx)).toMatchObject({
      valueSource: "inline",
      keepersecurityRef: null,
      encryptedValue: "enc:plain-value",
    });
  });

  it("clears the Keeper reference when a 1Password version comes back", async () => {
    const tx = transaction({
      config: config({
        valueSource: "onepassword",
        opRef: "op://vault/item/field",
      }),
      encryptedValue: null,
    });
    await restore(tx);
    expect(writtenToKey(tx)).toMatchObject({
      valueSource: "onepassword",
      opRef: "op://vault/item/field",
      keepersecurityRef: null,
    });
  });

  it("reads a version made before Keeper existed as having no reference", async () => {
    const old = config();
    delete old.keepersecurityRef;
    const tx = transaction({ config: old, encryptedValue: "enc:plain" });
    await restore(tx);
    expect(writtenToKey(tx)).toMatchObject({ keepersecurityRef: null });
  });
});
