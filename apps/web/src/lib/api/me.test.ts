import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { get, update } = await import("./me");
const { V2ApiError } = await import("./v2-client");

afterEach(() => {
  // Every call a case made is one the spec has, under the spec's names.
  everyCallInSpec(apiFetch.mock.calls);
  apiFetch.mockReset();
});

describe("GET /v2/me", () => {
  it("names no organization and no vault, whatever the URL holds", async () => {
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
    // The empty value overrides the id `apiFetch` reads off the URL. With a
    // stranger's organization there, the API answers 401 to the whole call.
    expect(apiFetch.mock.calls[0]?.[1]?.headers).toEqual({
      "X-Organization-Id": "",
    });
  });

  it("renames the person with PATCH /v2/me, naming no organization either", async () => {
    const renamed = { id: "u1", email: "a@example.com", name: "Ada" };
    apiFetch.mockResolvedValue(
      new Response(JSON.stringify(renamed), { status: 200 }),
    );
    expect(await update("Ada")).toEqual(renamed);
    const [path, init] = apiFetch.mock.calls[0] ?? [];
    expect(path).toBe("/v2/me");
    expect(init?.method).toBe("PATCH");
    expect(init?.body).toBe(JSON.stringify({ name: "Ada" }));
    expect(new Headers(init?.headers).get("X-Organization-Id")).toBe("");
  });

  it("throws the refusal, so a signed-out 401 is still an error", async () => {
    apiFetch.mockResolvedValue(new Response("{}", { status: 401 }));
    await expect(get()).rejects.toBeInstanceOf(V2ApiError);
  });
});
