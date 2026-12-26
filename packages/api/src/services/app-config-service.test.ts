import { beforeEach, describe, expect, it, vi } from "vitest";

// Select strict credential handling before any import evaluates.
await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(true);
});

interface Conn {
  id: string;
  workspaceId?: string;
  organizationId?: string;
  scope: string;
  provider: string;
  appConfigId: string | null;
}

interface ConnWhere {
  organizationId?: string;
  workspaceId?: string;
  scope?: string;
  provider?: string;
  appConfigId?: string;
}

const store = vi.hoisted(() => ({
  // Single row returned by appConfig.findUnique (fields picked by the caller).
  appConfigRow: null as {
    id: string;
    settings: Record<string, string>;
    credentials: string | null;
    enabled: boolean;
    organizationId?: string;
  } | null,
  connections: [] as Conn[],
  calls: [] as string[],
  deleteManyWheres: [] as ConnWhere[],
  countWheres: [] as ConnWhere[],
}));

const matches = (conn: Conn, where: ConnWhere) =>
  (where.organizationId === undefined ||
    conn.organizationId === where.organizationId) &&
  (where.workspaceId === undefined || conn.workspaceId === where.workspaceId) &&
  (where.scope === undefined || conn.scope === where.scope) &&
  (where.provider === undefined || conn.provider === where.provider) &&
  (where.appConfigId === undefined || conn.appConfigId === where.appConfigId);

vi.mock("@onecli/db", () => {
  const db = {
    appConfig: {
      findUnique: async () => store.appConfigRow,
      delete: async () => {
        store.calls.push("configDelete");
        return store.appConfigRow;
      },
      update: async () => {
        store.calls.push("configUpdate");
        return { id: store.appConfigRow?.id, enabled: false };
      },
    },
    appConnection: {
      deleteMany: async ({ where }: { where: ConnWhere }) => {
        store.calls.push("deleteMany");
        store.deleteManyWheres.push(where);
        const before = store.connections.length;
        store.connections = store.connections.filter((c) => !matches(c, where));
        return { count: before - store.connections.length };
      },
      count: async ({ where }: { where: ConnWhere }) => {
        store.countWheres.push(where);
        return store.connections.filter((c) => matches(c, where)).length;
      },
      // The coherence pre-capture reads the doomed connections (via an
      // OR of the two delete predicates) before deleting them.
      findMany: async ({
        where,
      }: {
        where: { OR?: ConnWhere[]; AND?: [ConnWhere, unknown] } & ConnWhere;
      }) => {
        // The close of waiting requests reads the live connections it is
        // about to lose (`AND: [the delete's where, not deleted]`), to
        // hold their rows.
        const asked = where.AND ? where.AND[0] : where;
        const conds = (asked as { OR?: ConnWhere[] }).OR ?? [asked];
        return store.connections
          .filter((c) => conds.some((w) => matches(c, w)))
          .map((c) => ({ id: c.id }));
      },
    },
    // No agents are assigned in these tests → no affected workspaces → the coherence
    // trigger no-ops (empty Promise.all), so the delete sequence is unchanged.
    agentAppConnection: {
      findMany: async () => [] as { agent: { workspaceId: string } }[],
    },
  };
  // A transaction is the same client here, and the row lock answers the
  // seeded row. What the locks hold against is in the pg proof
  // (app-config-sign-in-race.pg.test.ts).
  Object.assign(db, {
    $transaction: async (work: (tx: typeof db) => unknown) => work(db),
    $queryRaw: async () =>
      store.appConfigRow ? [{ id: store.appConfigRow.id }] : [],
  });
  return { Prisma: {}, db };
});

// The secret check's constant-time comparison, watched.
const timing = vi.hoisted(() => ({ calls: 0 }));
vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:crypto")>();
  return {
    ...real,
    timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
      timing.calls += 1;
      return real.timingSafeEqual(a, b);
    },
  };
});

vi.mock("../providers", () => ({
  getCrypto: () => ({
    encrypt: async (s: string) => `enc:${s}`,
    decrypt: async (s: string) => s.slice(4),
  }),
}));

vi.mock("../lib/logger", () => {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => logger,
  };
  return { logger };
});

import {
  deleteAppConfig,
  toggleAppConfigEnabled,
  countAppConfigDependents,
  getAppConfigCredentials,
  hasAppConfig,
  withUnchangedAppConfig,
} from "./app-config-service";

const seedConfig = (id = "cfg-1") => {
  store.appConfigRow = {
    id,
    settings: { clientId: "cid" },
    credentials: null,
    enabled: true,
  };
};

beforeEach(() => {
  store.appConfigRow = null;
  store.connections = [];
  store.calls = [];
  store.deleteManyWheres = [];
  store.countWheres = [];
});

describe("disconnectIfConnected via deleteAppConfig — org scope", () => {
  beforeEach(() => {
    seedConfig();
    store.connections = [
      // the config's own org-scoped connection
      {
        id: "org-conn",
        organizationId: "org-1",
        scope: "organization",
        provider: "prov",
        appConfigId: "cfg-1",
      },
      // a workspace connection this config minted (provenance link)
      {
        id: "proj-linked",
        workspaceId: "p-1",
        scope: "workspace",
        provider: "prov",
        appConfigId: "cfg-1",
      },
      // a workspace connection with NO link (env-minted / legacy) — must survive
      {
        id: "proj-unlinked",
        workspaceId: "p-2",
        scope: "workspace",
        provider: "prov",
        appConfigId: null,
      },
      // a workspace connection minted by a DIFFERENT config — must survive
      {
        id: "proj-other",
        workspaceId: "p-3",
        scope: "workspace",
        provider: "prov",
        appConfigId: "cfg-2",
      },
    ];
  });

  it("disconnects the org-scoped row and exactly the linked workspace rows", async () => {
    await deleteAppConfig({ organizationId: "org-1" }, "prov");

    const survivors = store.connections.map((c) => c.id).sort();
    expect(survivors).toEqual(["proj-other", "proj-unlinked"]);
  });

  it("disconnects BEFORE deleting the config row (SetNull would blind the sweep)", async () => {
    await deleteAppConfig({ organizationId: "org-1" }, "prov");

    expect(store.calls).toEqual(["deleteMany", "deleteMany", "configDelete"]);
  });
});

describe("disconnectIfConnected via deleteAppConfig — workspace scope stays blunt", () => {
  it("deletes all provider connections in the workspace and runs NO org FK sweep", async () => {
    seedConfig();
    store.connections = [
      {
        id: "p-conn",
        workspaceId: "p-1",
        scope: "workspace",
        provider: "prov",
        appConfigId: "cfg-1",
      },
    ];

    await deleteAppConfig({ workspaceId: "p-1" }, "prov");

    expect(store.deleteManyWheres).toEqual([
      { workspaceId: "p-1", provider: "prov" },
    ]);
    expect(store.calls).toEqual(["deleteMany", "configDelete"]);
  });
});

describe("toggleAppConfigEnabled — org scope disconnects before writing", () => {
  it("sweeps org + linked workspace rows, then updates", async () => {
    seedConfig();
    store.connections = [
      {
        id: "org-conn",
        organizationId: "org-1",
        scope: "organization",
        provider: "prov",
        appConfigId: "cfg-1",
      },
      {
        id: "proj-linked",
        workspaceId: "p-1",
        scope: "workspace",
        provider: "prov",
        appConfigId: "cfg-1",
      },
    ];

    await toggleAppConfigEnabled({ organizationId: "org-1" }, "prov", false);

    expect(store.calls).toEqual(["deleteMany", "deleteMany", "configUpdate"]);
    expect(store.connections).toHaveLength(0);
  });
});

describe("countAppConfigDependents", () => {
  it("counts org-scoped connections and linked workspace connections", async () => {
    seedConfig();
    store.connections = [
      {
        id: "org-a",
        organizationId: "org-1",
        scope: "organization",
        provider: "prov",
        appConfigId: "cfg-1",
      },
      {
        id: "org-b",
        organizationId: "org-1",
        scope: "organization",
        provider: "prov",
        appConfigId: "cfg-1",
      },
      {
        id: "proj-a",
        workspaceId: "p-1",
        scope: "workspace",
        provider: "prov",
        appConfigId: "cfg-1",
      },
      // unlinked + different-config workspace rows must not be counted
      {
        id: "proj-x",
        workspaceId: "p-2",
        scope: "workspace",
        provider: "prov",
        appConfigId: null,
      },
    ];

    const dependents = await countAppConfigDependents(
      { organizationId: "org-1" },
      "prov",
    );

    expect(dependents).toEqual({ orgConnections: 2, workspaceConnections: 1 });
    expect(store.countWheres).toContainEqual({
      deletedAt: null,
      organizationId: "org-1",
      scope: "organization",
      provider: "prov",
    });
    expect(store.countWheres).toContainEqual({
      deletedAt: null,
      appConfigId: "cfg-1",
      scope: "workspace",
    });
  });

  it("reports zero workspace dependents when there is no config row", async () => {
    store.appConfigRow = null;
    store.connections = [];

    const dependents = await countAppConfigDependents(
      { organizationId: "org-1" },
      "prov",
    );

    expect(dependents).toEqual({ orgConnections: 0, workspaceConnections: 0 });
  });
});

describe("hasAppConfig — configured means usable (enabled + credentials)", () => {
  it("true only when the row is enabled AND carries credentials", async () => {
    store.appConfigRow = {
      id: "c",
      settings: { clientId: "x" },
      credentials: "enc:secret",
      enabled: true,
    };
    expect(await hasAppConfig({ organizationId: "org-1" }, "prov")).toBe(true);
  });

  it("false when enabled but credentials are missing (half-saved config)", async () => {
    store.appConfigRow = {
      id: "c",
      settings: { clientId: "x" },
      credentials: null,
      enabled: true,
    };
    expect(await hasAppConfig({ organizationId: "org-1" }, "prov")).toBe(false);
  });

  it("false when the row is disabled", async () => {
    store.appConfigRow = {
      id: "c",
      settings: { clientId: "x" },
      credentials: "enc:secret",
      enabled: false,
    };
    expect(await hasAppConfig({ workspaceId: "p-1" }, "prov")).toBe(false);
  });
});

describe("getAppConfigCredentials reshape", () => {
  it("returns the serving row id alongside its fields", async () => {
    store.appConfigRow = {
      id: "cfg-9",
      settings: { clientId: "cid" },
      credentials: null,
      enabled: true,
    };

    expect(await getAppConfigCredentials({ workspaceId: "p" }, "prov")).toEqual(
      {
        appConfigId: "cfg-9",
        fields: { clientId: "cid" },
      },
    );
  });

  it("returns null for a disabled row", async () => {
    store.appConfigRow = {
      id: "cfg-9",
      settings: { clientId: "cid" },
      credentials: null,
      enabled: false,
    };

    expect(
      await getAppConfigCredentials({ workspaceId: "p" }, "prov"),
    ).toBeNull();
  });
});

describe("withUnchangedAppConfig — a sign-in stores only under the settings it used", () => {
  const scope = { workspaceId: "ws-1", organizationId: "org-1" };
  const fields = [
    { name: "clientId", secret: false },
    { name: "clientSecret", secret: true },
  ];
  const seedWithSecret = () => {
    seedConfig();
    // A sealed value opens for its row's organization.
    store.appConfigRow!.organizationId = "org-1";
    store.appConfigRow!.credentials = `enc:${JSON.stringify({ clientSecret: "s3" })}`;
  };

  it("runs the write while the row still holds the signed-in values", async () => {
    seedWithSecret();
    const write = vi.fn(async () => "stored");
    await expect(
      withUnchangedAppConfig(
        scope,
        "cfg-1",
        { clientId: "cid", clientSecret: "s3" },
        fields,
        write,
      ),
    ).resolves.toBe("stored");
    expect(write).toHaveBeenCalledOnce();
  });

  it("refuses when a field changed during sign-in", async () => {
    seedWithSecret();
    const write = vi.fn(async () => "stored");
    await expect(
      withUnchangedAppConfig(
        scope,
        "cfg-1",
        { clientId: "old", clientSecret: "s3" },
        fields,
        write,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(write).not.toHaveBeenCalled();
  });

  it("refuses when the secret changed during sign-in, comparing it in constant time", async () => {
    seedWithSecret();
    timing.calls = 0;
    const write = vi.fn(async () => "stored");
    await expect(
      withUnchangedAppConfig(
        scope,
        "cfg-1",
        { clientId: "cid", clientSecret: "s2" },
        fields,
        write,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(write).not.toHaveBeenCalled();
    expect(timing.calls).toBe(1);
  });

  it("refuses when the row was disabled or removed", async () => {
    seedConfig();
    store.appConfigRow!.enabled = false;
    const write = vi.fn(async () => "stored");
    const signIn = () =>
      withUnchangedAppConfig(
        scope,
        "cfg-1",
        { clientId: "cid" },
        fields,
        write,
      );
    await expect(signIn()).rejects.toMatchObject({ code: "CONFLICT" });
    store.appConfigRow = null;
    await expect(signIn()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(write).not.toHaveBeenCalled();
  });
});
