import { afterEach, describe, expect, it, vi } from "vitest";
import { answerAccessBodySchema } from "@onecli/api/lib/openapi/access-requests";
import { specOperation } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { answer, list } = await import("./v2-access-requests");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => {
  const path = apiFetch.mock.calls[n]?.[0] ?? "";
  const init = apiFetch.mock.calls[n]?.[1];
  return {
    path,
    method: init?.method ?? "",
    url: new URL(path, "http://api.test"),
    headers: new Headers(init?.headers),
    body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
  };
};

const inSpec = (n = 0) => specOperation(call(n).method, call(n).path);

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2 access requests client", () => {
  it("lists with the API's page size and nothing else when nothing is asked", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({});
    expect(call().method).toBe("GET");
    expect(call().path).toBe("/v2/access-requests?limit=50");
    inSpec();
  });

  it("sends each filter under the name the API reads", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({
      vaultId: "v1",
      sessionId: "as1",
      status: "pending",
      cursor: "abc.def",
    });
    expect(call().url.pathname).toBe("/v2/access-requests");
    expect(Object.fromEntries(call().url.searchParams)).toEqual({
      vault: "v1",
      session: "as1",
      status: "pending",
      cursor: "abc.def",
      limit: "50",
    });
    inSpec();
  });

  it("leaves an empty filter out, so it never narrows the list", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({ vaultId: null, sessionId: null, status: null, cursor: null });
    expect([...call().url.searchParams.keys()]).toEqual(["limit"]);
  });

  it.each([
    ["allow", { decision: "allow" as const }],
    ["deny", { decision: "deny" as const }],
    [
      "allow with the service added for it",
      { decision: "allow" as const, serviceId: "s1" },
    ],
  ])("answers %s with a PATCH the API's schema takes", async (_what, body) => {
    apiFetch.mockResolvedValue(json({ id: "r1" }));
    await answer("r/1", body);
    expect(call().method).toBe("PATCH");
    expect(call().path).toBe("/v2/access-requests/r%2F1");
    expect(call().body).toEqual(body);
    expect(answerAccessBodySchema.safeParse(call().body).success).toBe(true);
    inSpec();
  });

  it("names no organization of its own: the page's address does", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({ vaultId: "v1" });
    expect(call().headers.has("X-Organization-Id")).toBe(false);
  });
});
