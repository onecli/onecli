import { afterEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { get } = await import("./me");
const { V2ApiError } = await import("./v2-client");

afterEach(() => {
  apiFetch.mockReset();
});

describe("GET /v2/me", () => {
  it("names no organization and no workspace, whatever the URL holds", async () => {
    const body = {
      user: { id: "u1", email: "a@example.com", name: "A" },
      organizations: [],
      activeOrganizationId: "o1",
    };
    apiFetch.mockResolvedValue(
      new Response(JSON.stringify(body), { status: 200 }),
    );
    expect(await get()).toEqual(body);
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/me");
    // Empty values override the ids `apiFetch` reads off the URL. With a
    // stranger's organization there, the API answers 401 to the whole call.
    expect(apiFetch.mock.calls[0]?.[1]?.headers).toEqual({
      "X-Organization-Id": "",
      "X-Workspace-Id": "",
    });
  });

  it("throws the refusal, so a signed-out 401 is still an error", async () => {
    apiFetch.mockResolvedValue(new Response("{}", { status: 401 }));
    await expect(get()).rejects.toBeInstanceOf(V2ApiError);
  });
});
