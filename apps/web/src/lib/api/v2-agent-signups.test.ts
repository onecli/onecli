import { afterEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { approve, deny, refusalText, vaults, verify } =
  await import("./v2-agent-signups");
const { V2ApiError } = await import("./v2-client");

const SIGNUP = {
  id: "s1",
  name: "scout",
  runtime: "linux",
  expiresAt: "2026-11-26T17:15:00.000Z",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => {
  const init = apiFetch.mock.calls[n]?.[1];
  return {
    path: apiFetch.mock.calls[n]?.[0],
    method: init?.method,
    body: typeof init?.body === "string" ? init.body : undefined,
    headers: init?.headers as Record<string, string> | undefined,
  };
};

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2/agent-signups client", () => {
  it("looks a code up with the code in the body and the picked organization", async () => {
    apiFetch.mockResolvedValue(json(SIGNUP));
    expect(await verify("KTRM-DQWX", "org-1")).toEqual(SIGNUP);
    expect(call().path).toBe("/v2/agent-signups/verify");
    expect(call().method).toBe("POST");
    expect(call().body).toBe(JSON.stringify({ userCode: "KTRM-DQWX" }));
    expect(call().headers?.["X-Organization-Id"]).toBe("org-1");
  });

  it("approves and denies by id, with the code in the body, never in the path", async () => {
    apiFetch.mockImplementation(async () => json(SIGNUP));
    await approve("s 1/x", "KTRM-DQWX", "vault-1", "org-2");
    await deny("s 1/x", "KTRM-DQWX", "org-2");
    expect(call(0).path).toBe("/v2/agent-signups/s%201%2Fx/approve");
    expect(call(0).body).toBe(
      JSON.stringify({ userCode: "KTRM-DQWX", vaultId: "vault-1" }),
    );
    expect(call(1).path).toBe("/v2/agent-signups/s%201%2Fx/deny");
    expect(call(1).body).toBe(JSON.stringify({ userCode: "KTRM-DQWX" }));
    for (const n of [0, 1]) {
      expect(call(n).path).not.toContain("KTRM");
      expect(call(n).headers?.["X-Organization-Id"]).toBe("org-2");
      // The answer of these calls is never stored for a retry.
      expect(call(n).headers?.["Idempotency-Key"]).toBeUndefined();
    }
  });

  it("reads the vaults of the picked organization", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await vaults("org-3");
    expect(call().path).toBe("/v2/vaults?limit=100");
    expect(call().headers?.["X-Organization-Id"]).toBe("org-3");
  });

  it("throws the API's refusal, and shows its words", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: {
            code: "rate_limited",
            message: "Too many wrong codes. Wait 15 minutes, then try again.",
            details: [],
            requestId: "r1",
          },
        },
        429,
      ),
    );
    const error: unknown = await verify("BBBB-BBBB", "org-1").catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(V2ApiError);
    expect(refusalText(error)).toBe(
      "Too many wrong codes. Wait 15 minutes, then try again.",
    );
  });

  it("shows fixed words for anything that is not the API's refusal", async () => {
    expect(refusalText(new Error("socket hang up"))).toBe(
      "Something went wrong. Try again.",
    );
    apiFetch.mockResolvedValue(
      new Response("<html>502</html>", { status: 502 }),
    );
    const error: unknown = await verify("BBBB-BBBB", "org-1").catch(
      (e: unknown) => e,
    );
    expect(refusalText(error)).toBe("Something went wrong. Try again.");
  });
});
