import { beforeEach, describe, expect, it, vi } from "vitest";

// What a connect form starts from on a reconnect: only the fields the app
// marks, from metadata alone, and only for a connection inside the caller's
// organization. The credentials column is never selected.

const store = vi.hoisted(() => ({
  row: null as { provider?: string; metadata: unknown } | null,
  finds: [] as { where: Record<string, unknown>; select: unknown }[],
  view: { id: "svc-1", kind: "app", app: "aws" } as {
    id: string;
    kind: string;
    app: string | null;
  },
  getService: null as ((...args: unknown[]) => unknown) | null,
}));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    appConnection: {
      findFirst: async (args: {
        where: Record<string, unknown>;
        select: unknown;
      }) => {
        store.finds.push(args);
        return store.row;
      },
    },
  },
}));

vi.mock("./service-service", () => ({
  getService: async (...args: unknown[]) => {
    if (store.getService) return store.getService(...args);
    return store.view;
  },
}));

const { getOrgConnectionConnectFields, getServiceConnectFields } =
  await import("./connect-fields-service");
const { ServiceError } = await import("./errors");

const CALLER = { organizationId: "org-1", userId: "u-1" } as never;

// AWS's documented example key id, built in parts.
const KEY_ID = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
const AWS_METADATA = {
  name: "AWS",
  region: "eu-west-2",
  keyId: "AKIA...MPLE",
  accessKeyId: KEY_ID,
  accountId: "123456789012",
  iamUser: "dana",
  // Never there, and never answered if it were.
  secretAccessKey: "PLANTED-must-never-leave",
};

beforeEach(() => {
  store.row = { provider: "aws", metadata: AWS_METADATA };
  store.finds = [];
  store.view = { id: "svc-1", kind: "app", app: "aws" };
  store.getService = null;
});

describe("a vault service's connect fields", () => {
  it("answers only the fields the app fills in again, never a secret or anything else", async () => {
    const fields = await getServiceConnectFields(CALLER, "svc-1");
    expect(fields).toEqual({ accessKeyId: KEY_ID, region: "eu-west-2" });
    expect(JSON.stringify(fields)).not.toContain("PLANTED");
  });

  it("reads metadata alone, inside the caller's organization", async () => {
    await getServiceConnectFields(CALLER, "svc-1");
    expect(store.finds).toHaveLength(1);
    expect(store.finds[0]!.select).toEqual({ metadata: true });
    expect(store.finds[0]!.where).toEqual({
      id: "svc-1",
      scope: "workspace",
      deletedAt: null,
      workspace: { organizationId: "org-1" },
    });
  });

  it("asks the service read first, so its refusal is the answer", async () => {
    store.getService = () => {
      throw new ServiceError("NOT_FOUND", "Service not found.");
    };
    await expect(getServiceConnectFields(CALLER, "other")).rejects.toThrow(
      "Service not found.",
    );
    expect(store.finds).toHaveLength(0);
  });

  it("answers nothing for a key, and reads no connection", async () => {
    store.view = { id: "svc-1", kind: "key", app: null };
    expect(await getServiceConnectFields(CALLER, "svc-1")).toEqual({});
    expect(store.finds).toHaveLength(0);
  });

  it("answers nothing for an app with no field to fill in again", async () => {
    store.view = { id: "svc-1", kind: "app", app: "stripe" };
    expect(await getServiceConnectFields(CALLER, "svc-1")).toEqual({});
  });

  it("answers nothing for metadata of another shape", async () => {
    store.row = { metadata: ["eu-west-2"] };
    expect(await getServiceConnectFields(CALLER, "svc-1")).toEqual({});
    store.row = { metadata: { region: 7, accessKeyId: "" } };
    expect(await getServiceConnectFields(CALLER, "svc-1")).toEqual({});
  });
});

describe("an organization connection's connect fields", () => {
  it("answers the marked fields of the organization's own connection", async () => {
    expect(await getOrgConnectionConnectFields("org-1", "conn-1")).toEqual({
      accessKeyId: KEY_ID,
      region: "eu-west-2",
    });
  });

  it("fences the organization and the scope in the query, and selects no credentials", async () => {
    await getOrgConnectionConnectFields("org-1", "conn-1");
    expect(store.finds[0]!.where).toEqual({
      id: "conn-1",
      scope: "organization",
      organizationId: "org-1",
      deletedAt: null,
    });
    expect(store.finds[0]!.select).toEqual({ provider: true, metadata: true });
  });

  it("is NOT_FOUND for a connection the query does not find", async () => {
    store.row = null;
    await expect(
      getOrgConnectionConnectFields("org-2", "conn-1"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("reads the region an AWS role holds", async () => {
    store.row = {
      provider: "aws-role",
      metadata: { name: "AWS 123456789012 (eu-west-2)", region: "eu-west-2" },
    };
    expect(await getOrgConnectionConnectFields("org-1", "conn-1")).toEqual({
      region: "eu-west-2",
    });
  });
});
