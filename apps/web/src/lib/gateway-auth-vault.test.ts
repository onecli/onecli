import { afterEach, describe, expect, it, vi } from "vitest";

// The vault a gateway call names. The lane this file runs in decides how
// the person is authenticated. The workspace header is the same in both,
// and is all that is read here.

const url = vi.hoisted(() => ({ workspace: undefined as string | undefined }));
vi.mock("@/lib/api-fetch", () => ({
  getAuthToken: async () => "session-token",
  getWorkspaceId: () => url.workspace,
}));

const { getGatewayFetchOptions } = await import("./gateway-auth");

const named = async (vaultId?: string): Promise<string | undefined> =>
  (await getGatewayFetchOptions(vaultId)).headers["X-Workspace-Id"];

afterEach(() => {
  url.workspace = undefined;
});

describe("the vault a gateway call names", () => {
  it("with no vault given and none in the URL, names none, as before", async () => {
    const options = await getGatewayFetchOptions();
    expect("X-Workspace-Id" in options.headers).toBe(false);
  });

  it("with no vault given, names the one in the URL, as before", async () => {
    url.workspace = "ws-url";
    expect(await named()).toBe("ws-url");
  });

  it("names the vault it is given when the URL holds none", async () => {
    expect(await named("vault-1")).toBe("vault-1");
  });

  it("names the vault it is given, not the one in the URL", async () => {
    url.workspace = "ws-url";
    expect(await named("vault-1")).toBe("vault-1");
  });

  it("reads an empty vault id as none given", async () => {
    url.workspace = "ws-url";
    expect(await named("")).toBe("ws-url");
  });

  it("changes nothing else of the options when a vault is given", async () => {
    const before = await getGatewayFetchOptions();
    const after = await getGatewayFetchOptions("vault-1");
    const rest = Object.fromEntries(
      Object.entries(after.headers).filter(
        ([name]) => name !== "X-Workspace-Id",
      ),
    );
    expect(rest).toEqual(before.headers);
    expect(after.credentials).toBe(before.credentials);
  });
});
