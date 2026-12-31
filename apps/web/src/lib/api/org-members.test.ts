import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec, hasPrivateSpec } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { list, toMemberRow } = await import("./org-members");
const { V2ApiError } = await import("./v2-client");

const MEMBER = {
  id: "user-1",
  email: "ada@example.com",
  name: "Ada",
  role: "admin",
  status: "active",
  createdAt: "2026-11-01T10:00:00.000Z",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const sent = (n = 0) => {
  const path = apiFetch.mock.calls[n]?.[0] ?? "";
  return { path, query: new URLSearchParams(path.split("?")[1] ?? "") };
};

// `/v2/members` is a route of the private folders, listed in their own
// spec file. Where the build has that file every call is held to it. The
// cases hold the path and the query names themselves as well, for a build
// that has not.
afterEach(() => {
  if (hasPrivateSpec) everyCallInSpec(apiFetch.mock.calls);
  apiFetch.mockReset();
});

describe("the members client", () => {
  it("turns a /v2 member into the row the pickers read", () => {
    expect(toMemberRow(MEMBER)).toEqual({
      userId: "user-1",
      email: "ada@example.com",
      name: "Ada",
      role: "admin",
      status: "active",
      joinedAt: "2026-11-01T10:00:00.000Z",
    });
  });

  it("asks for a full page by default, and hands back the rows with the next cursor", async () => {
    apiFetch.mockResolvedValue(json({ data: [MEMBER], nextCursor: "c2" }));
    const page = await list();
    expect(page).toEqual({ data: [toMemberRow(MEMBER)], nextCursor: "c2" });
    expect(sent().path.split("?")[0]).toBe("/v2/members");
    expect([...sent().query.entries()]).toEqual([["limit", "100"]]);
  });

  it("never asks for more than the 100 rows a /v2 page holds", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await list({ limit: 500 });
    expect(sent().query.get("limit")).toBe("100");
    await list({ limit: 20 });
    expect(sent(1).query.get("limit")).toBe("20");
  });

  it("sends the cursor and the status it was given", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await list({ cursor: "c2", status: "suspended" });
    expect(sent().query.get("cursor")).toBe("c2");
    expect(sent().query.get("status")).toBe("suspended");
  });

  it("throws a plain member's 403 with its status", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: { code: "forbidden", message: "Admins only", details: [] },
        },
        403,
      ),
    );
    const error = await list().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({ status: 403 });
  });
});
