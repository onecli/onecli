import { afterEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { oldLinkReads } = await import("./old-links");

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const headersOf = (call: number): Record<string, string> => {
  const headers = apiFetch.mock.calls[call]?.[1]?.headers;
  return headers && !(headers instanceof Headers) && !Array.isArray(headers)
    ? headers
    : {};
};

afterEach(() => {
  apiFetch.mockReset();
});

describe("oldLinkReads.vault", () => {
  it("asks /v2/vaults/{id} in the named organization, with no workspace", async () => {
    apiFetch.mockResolvedValue(json(200, { id: "v1", name: "Engineering" }));
    expect(await oldLinkReads.vault("v1", "o2")).toEqual({
      status: 200,
      id: "v1",
    });
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/vaults/v1");
    expect(apiFetch.mock.calls[0]?.[1]?.method).toBe("GET");
    // The empty workspace header overrides the one apiFetch reads off a
    // `/w/` URL, which the API would otherwise resolve first.
    expect(headersOf(0)).toEqual({
      "X-Organization-Id": "o2",
      "X-Workspace-Id": "",
    });
  });

  it("encodes the id, so a crafted one stays one path segment", async () => {
    apiFetch.mockResolvedValue(json(404, {}));
    await oldLinkReads.vault("../me?x=1", "o1");
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/vaults/..%2Fme%3Fx%3D1");
  });

  it("answers the status of a refusal, and 0 when there is no answer", async () => {
    apiFetch.mockResolvedValueOnce(
      json(404, {
        error: { code: "not_found", message: "No.", details: [] },
      }),
    );
    expect(await oldLinkReads.vault("v1", "o1")).toEqual({ status: 404 });
    apiFetch.mockResolvedValueOnce(json(500, {}));
    expect(await oldLinkReads.vault("v1", "o1")).toEqual({ status: 500 });
    apiFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await oldLinkReads.vault("v1", "o1")).toEqual({ status: 0 });
  });
});

describe("oldLinkReads.agent", () => {
  it("asks /v2/agents/{id} in the named organization", async () => {
    apiFetch.mockResolvedValue(
      json(200, { id: "a1", vaultId: "v1", name: "qa-7f3a" }),
    );
    expect(await oldLinkReads.agent("a1", "o2")).toEqual({
      status: 200,
      id: "a1",
      vaultId: "v1",
    });
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/agents/a1");
    expect(headersOf(0)["X-Organization-Id"]).toBe("o2");
    expect(headersOf(0)["X-Workspace-Id"]).toBe("");
  });

  it("answers the status of a refusal", async () => {
    apiFetch.mockResolvedValue(json(403, {}));
    expect(await oldLinkReads.agent("a1", "o1")).toEqual({ status: 403 });
  });
});

describe("oldLinkReads.me", () => {
  it("answers the organization ids and the active one", async () => {
    apiFetch.mockResolvedValue(
      json(200, {
        user: { id: "u1", email: "a@example.com", name: null },
        organizations: [
          { id: "o1", name: "One", slug: "one", role: "owner" },
          { id: "o2", name: "Two", slug: "two", role: "member" },
        ],
        activeOrganizationId: "o2",
      }),
    );
    expect(await oldLinkReads.me()).toEqual({
      organizationIds: ["o1", "o2"],
      activeOrganizationId: "o2",
    });
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/me");
  });

  it("is null when the call is refused or fails", async () => {
    apiFetch.mockResolvedValueOnce(json(401, {}));
    expect(await oldLinkReads.me()).toBeNull();
    apiFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await oldLinkReads.me()).toBeNull();
  });
});

describe("oldLinkReads.isApp", () => {
  it("asks /v2/apps in the named organization, with no workspace", async () => {
    apiFetch.mockResolvedValue(
      json(200, {
        data: [{ id: "gmail" }, { id: "github" }],
        nextCursor: null,
      }),
    );
    expect(await oldLinkReads.isApp("github", "o2")).toBe(true);
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/apps");
    expect(headersOf(0)).toEqual({
      "X-Organization-Id": "o2",
      "X-Workspace-Id": "",
    });
  });

  it("is false for an id the list does not hold, or a failed read", async () => {
    apiFetch.mockResolvedValueOnce(
      json(200, { data: [{ id: "gmail" }], nextCursor: null }),
    );
    expect(await oldLinkReads.isApp("openai", "o1")).toBe(false);
    apiFetch.mockResolvedValueOnce(json(500, {}));
    expect(await oldLinkReads.isApp("gmail", "o1")).toBe(false);
    apiFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await oldLinkReads.isApp("gmail", "o1")).toBe(false);
  });
});

describe("an empty organization id", () => {
  it.each([
    ["vault", () => oldLinkReads.vault("v1", "")],
    ["agent", () => oldLinkReads.agent("a1", " ")],
    ["isApp", () => oldLinkReads.isApp("gmail", "")],
  ])("%s refuses it before any call", async (_name, call) => {
    await expect(call()).rejects.toThrow("No organization to ask in.");
    expect(apiFetch).not.toHaveBeenCalled();
  });
});
