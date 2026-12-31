import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalDecisionBodySchema } from "@onecli/api/lib/openapi/approvals";
import { specOperation } from "./spec-for-tests";

/**
 * The client behind the bell and the Waiting box: the list of what waits on
 * a person, and the write behind Approve, Deny and Always allow.
 */

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { decide, list } = await import("./v2-approvals");
const { V2ApiError } = await import("./v2-client");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => {
  const path = apiFetch.mock.calls[n]?.[0] ?? "";
  const init = apiFetch.mock.calls[n]?.[1];
  return {
    path,
    method: init?.method ?? "GET",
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

describe("/v2 approvals client", () => {
  it("lists what waits on every vault the person uses, with no query", async () => {
    const answer = { data: [], truncated: false };
    apiFetch.mockResolvedValue(json(answer));
    expect(await list(null)).toEqual(answer);
    expect(call().method).toBe("GET");
    expect(call().path).toBe("/v2/approvals");
    expect(call().body).toBeUndefined();
    inSpec();
  });

  it("lists one vault's under ?vault=, encoded", async () => {
    apiFetch.mockResolvedValue(json({ data: [], truncated: false }));
    await list("v 1&x=y");
    expect(call().url.pathname).toBe("/v2/approvals");
    expect(Object.fromEntries(call().url.searchParams)).toEqual({
      vault: "v 1&x=y",
    });
    inSpec();
  });

  it.each(["approve", "deny", "always_allow"] as const)(
    "answers one request with %s, on its vault, in a body the API takes",
    async (decision) => {
      apiFetch.mockResolvedValue(json({ id: "ap1", decision }));
      await decide({ id: "ap1", vaultId: "v1" }, decision);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      expect(call().method).toBe("PATCH");
      expect(call().path).toBe("/v2/approvals/ap1");
      expect(call().body).toEqual({ decision, vault: "v1" });
      expect(approvalDecisionBodySchema.safeParse(call().body).success).toBe(
        true,
      );
      inSpec();
    },
  );

  it("names no organization of its own: the screen's is added under it", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], truncated: false }),
    );
    await list("v1");
    await decide({ id: "ap1", vaultId: "v1" }, "approve");
    expect(call(0).headers.has("X-Organization-Id")).toBe(false);
    expect(call(1).headers.has("X-Organization-Id")).toBe(false);
  });

  // The approve page: its address names no organization, so it names the
  // vault's in the call.
  it("names the organization it is given, in the same calls", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], truncated: false }),
    );
    await list("v1", "o2");
    await decide({ id: "ap1", vaultId: "v1" }, "deny", "o2");
    expect(call(0).path).toBe("/v2/approvals?vault=v1");
    expect(call(0).method).toBe("GET");
    expect(call(0).headers.get("X-Organization-Id")).toBe("o2");
    expect(call(1).path).toBe("/v2/approvals/ap1");
    expect(call(1).method).toBe("PATCH");
    expect(call(1).body).toEqual({ decision: "deny", vault: "v1" });
    expect(call(1).headers.get("X-Organization-Id")).toBe("o2");
    inSpec(0);
    inSpec(1);
  });

  it.each(["", "  "])(
    "never sends an empty organization (%j): nothing is asked or answered",
    (org) => {
      expect(() => list("v1", org)).toThrow();
      expect(() =>
        decide({ id: "ap1", vaultId: "v1" }, "approve", org),
      ).toThrow();
      expect(apiFetch).not.toHaveBeenCalled();
    },
  );

  it("keeps a crafted id as one part of the path", async () => {
    apiFetch.mockResolvedValue(json({ id: "x", decision: "deny" }));
    await decide({ id: "../x?y#z", vaultId: "v1" }, "deny");
    expect(call().path).toBe("/v2/approvals/..%2Fx%3Fy%23z");
    inSpec();
  });

  it("throws a refusal as a V2ApiError with its status and request id", async () => {
    apiFetch.mockImplementation(async () =>
      json(
        {
          error: {
            code: "conflict",
            message: "Already answered.",
            details: [],
            requestId: "req-7",
          },
        },
        409,
      ),
    );
    for (const run of [
      () => list("v1"),
      () => decide({ id: "ap1", vaultId: "v1" }, "approve"),
    ]) {
      const error: unknown = await run().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(V2ApiError);
      expect(error).toMatchObject({ status: 409, requestId: "req-7" });
    }
  });
});
