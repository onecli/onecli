import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The small `/v1` clients: one call each. What is worth holding is the path,
 * the method, the scope header where a call names one, and that a refusal
 * comes out as an `ApiError` with its status.
 */

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { ApiError } = await import("./client");
const user = await import("./user");
const org = await import("./org");
const awsExternalId = await import("./aws-external-id");
const appPermissions = await import("./app-permissions");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => ({
  path: apiFetch.mock.calls[n]?.[0],
  init: apiFetch.mock.calls[n]?.[1],
});

afterEach(() => {
  apiFetch.mockReset();
});

describe("the account client", () => {
  it("reads what deleting the account would remove, as the list inside the answer", async () => {
    const organizations = [{ id: "org-1", name: "Acme" }];
    apiFetch.mockResolvedValue(json({ organizations }));
    await expect(user.deletionImpact()).resolves.toEqual(organizations);
    expect(call().path).toBe("/v1/user/deletion-impact");
    expect(call().init?.method).toBeUndefined();
  });

  it("deletes the account with no body, and throws a 409 with its status", async () => {
    apiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(user.remove()).resolves.toBeUndefined();
    expect(call().path).toBe("/v1/user");
    expect(call().init?.method).toBe("DELETE");
    expect(call().init?.body).toBeUndefined();

    apiFetch.mockResolvedValueOnce(
      json({ error: { message: "An organization still has members" } }, 409),
    );
    const error = await user.remove().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 409,
      message: "An organization still has members",
    });
  });
});

describe("the membership client", () => {
  it("reads the caller's standing in the organization", async () => {
    const membership = { role: "admin" };
    apiFetch.mockResolvedValue(json(membership));
    await expect(org.membership()).resolves.toEqual(membership);
    expect(call().path).toBe("/v1/org/membership");
    expect(call().init).toBeUndefined();
  });

  it("throws a refusal with its status", async () => {
    apiFetch.mockResolvedValue(json({ error: "Not a member" }, 403));
    await expect(org.membership()).rejects.toMatchObject({
      status: 403,
      message: "Not a member",
    });
  });
});

describe("the AWS external id client", () => {
  const PATH = "/v1/org/apps/aws-external-id";

  it("names the organization when it is given one, and never the vault with it", async () => {
    apiFetch.mockResolvedValue(json({ externalId: "ext-1" }));
    await expect(
      awsExternalId.get({ orgId: "org-1", vaultId: "vault-1" }),
    ).resolves.toEqual({ externalId: "ext-1" });
    expect(call().path).toBe(PATH);
    const headers = new Headers(call().init?.headers);
    expect(headers.get("X-Organization-Id")).toBe("org-1");
    expect(headers.has("X-Workspace-Id")).toBe(false);
  });

  it("names the vault when there is no organization", async () => {
    apiFetch.mockResolvedValue(json({ externalId: "ext-1" }));
    await awsExternalId.get({ vaultId: "vault-1" });
    const headers = new Headers(call().init?.headers);
    expect(headers.get("X-Workspace-Id")).toBe("vault-1");
    expect(headers.has("X-Organization-Id")).toBe(false);
  });

  it.each([
    ["no scope", undefined],
    ["an empty scope", {}],
    ["an empty vault id", { vaultId: "" }],
  ])("sends no scope header of its own for %s", async (_label, scope) => {
    apiFetch.mockResolvedValue(json({ externalId: "ext-1" }));
    await awsExternalId.get(scope);
    expect(call().path).toBe(PATH);
    expect(call().init).toBeUndefined();
  });

  // An organization named with an empty id is not "none named": the API
  // would answer for the person's default organization. It is refused
  // before any call.
  it.each(["", "  "])(
    "refuses an organization named %j, and calls nothing",
    (orgId) => {
      expect(() => awsExternalId.get({ orgId, vaultId: "vault-1" })).toThrow(
        "No organization to ask in.",
      );
      expect(apiFetch).not.toHaveBeenCalled();
    },
  );
});

describe("the app permission catalog client", () => {
  it("reads the catalog, which names no organization and no vault", async () => {
    const catalog = [{ provider: "github", groups: [] }];
    apiFetch.mockResolvedValue(json(catalog));
    await expect(appPermissions.list()).resolves.toEqual(catalog);
    expect(call().path).toBe("/v1/apps/permission-definitions");
    expect(call().init).toBeUndefined();
  });
});
