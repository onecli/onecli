import { afterEach, describe, expect, it, vi } from "vitest";
import { specOperation } from "./spec-for-tests";

/**
 * The approve page's read of its session, against the call it really
 * makes. The page's address names no organization, so the read names it.
 */

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { session } = await import("./approve-link");
const { V2ApiError } = await import("./v2-client");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = () => {
  const path = apiFetch.mock.calls[0]?.[0] ?? "";
  const init = apiFetch.mock.calls[0]?.[1];
  return {
    path,
    method: init?.method ?? "GET",
    organization: new Headers(init?.headers).get("X-Organization-Id"),
  };
};

afterEach(() => {
  apiFetch.mockReset();
});

describe("the approve page's read of its session", () => {
  it("names its organization in the call, and is a call the spec has", async () => {
    const answer = { id: "s1", vaultId: "v1", name: "scout" };
    apiFetch.mockResolvedValue(json(answer));
    expect(await session("s1", "o2")).toEqual(answer);
    expect(call()).toEqual({
      path: "/v2/agent-sessions/s1",
      method: "GET",
      organization: "o2",
    });
    specOperation(call().method, call().path);
  });

  it("keeps a crafted id as one part of the path", async () => {
    apiFetch.mockResolvedValue(json({}));
    await session("../x?y#z", "o2");
    expect(call().path).toBe("/v2/agent-sessions/..%2Fx%3Fy%23z");
  });

  it.each(["", "  "])("never sends an empty organization (%j)", (org) => {
    expect(() => session("s1", org)).toThrow();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("throws a refusal as a V2ApiError", async () => {
    apiFetch.mockResolvedValue(
      json({ error: { code: "not_found", message: "no", details: [] } }, 404),
    );
    const error: unknown = await session("s1", "o2").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({ status: 404 });
  });
});
