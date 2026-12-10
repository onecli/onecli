import { afterEach, describe, expect, it, vi } from "vitest";
import {
  changeAgentSessionBodySchema,
  startAgentSessionBodySchema,
} from "@onecli/api/lib/openapi/agent-sessions";
import { specOperation } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { addService, change, end, get, list, removeService, start } =
  await import("./v2-agent-sessions");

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

/** The call is one the spec has, under the query names the spec reads. */
const inSpec = (n = 0) => specOperation(call(n).method, call(n).path);

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2 agent sessions client", () => {
  it("lists with the API's page size and nothing else when nothing is asked", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({});
    expect(call().method).toBe("GET");
    expect(call().path).toBe("/v2/agent-sessions?limit=50");
    inSpec();
  });

  it("sends each filter under the name the API reads", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({
      vaultId: "v1",
      serviceId: "s1",
      status: "ended",
      q: "prod bot",
      cursor: "abc.def",
      limit: 1,
    });
    expect(call().url.pathname).toBe("/v2/agent-sessions");
    expect(Object.fromEntries(call().url.searchParams)).toEqual({
      vault: "v1",
      service: "s1",
      status: "ended",
      q: "prod bot",
      cursor: "abc.def",
      limit: "1",
    });
    inSpec();
  });

  it("leaves an empty filter out, so it never narrows the list", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({ vaultId: null, serviceId: null, status: null, q: "" });
    expect([...call().url.searchParams.keys()]).toEqual(["limit"]);
  });

  it("reads one session by an encoded id", async () => {
    apiFetch.mockResolvedValue(json({ id: "a/b" }));
    await get("a/b");
    expect(call().method).toBe("GET");
    expect(call().path).toBe("/v2/agent-sessions/a%2Fb");
    inSpec();
  });

  it("starts with the body as given, and no idempotency key", async () => {
    const body = { vaultId: "v1", services: ["s1"], expiresIn: 3600 };
    apiFetch.mockResolvedValue(json({ id: "as1", token: "planted" }, 201));
    await start(body);
    expect(call().method).toBe("POST");
    expect(call().path).toBe("/v2/agent-sessions");
    expect(call().body).toEqual(body);
    expect(startAgentSessionBodySchema.safeParse(call().body).success).toBe(
      true,
    );
    // The answer holds the token: the API stores no copy of it to replay.
    expect(call().headers.has("Idempotency-Key")).toBe(false);
    inSpec();
  });

  it("changes a name or an end with a PATCH the API's schema takes", async () => {
    apiFetch.mockResolvedValue(json({ id: "as1" }));
    await change("as/1", { name: "Prod bot", noExpiry: true });
    expect(call().method).toBe("PATCH");
    expect(call().path).toBe("/v2/agent-sessions/as%2F1");
    expect(call().body).toEqual({ name: "Prod bot", noExpiry: true });
    expect(changeAgentSessionBodySchema.safeParse(call().body).success).toBe(
      true,
    );
    inSpec();
  });

  it("ends with a DELETE and no body", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await end("as/1");
    expect(call().method).toBe("DELETE");
    expect(call().path).toBe("/v2/agent-sessions/as%2F1");
    expect(call().body).toBeUndefined();
    inSpec();
  });

  it("gives and takes one service by both encoded ids, with no body", async () => {
    apiFetch.mockImplementation(
      async () => new Response(null, { status: 204 }),
    );
    await addService("as/1", "s/1");
    expect(call(0).method).toBe("PUT");
    expect(call(0).path).toBe("/v2/agent-sessions/as%2F1/services/s%2F1");
    expect(call(0).body).toBeUndefined();
    inSpec(0);

    await removeService("as/1", "s/1");
    expect(call(1).method).toBe("DELETE");
    expect(call(1).path).toBe("/v2/agent-sessions/as%2F1/services/s%2F1");
    inSpec(1);
  });

  it("names no organization of its own: the page's address does", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({ vaultId: "v1" });
    expect(call().headers.has("X-Organization-Id")).toBe(false);
  });
});
