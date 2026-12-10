import { afterEach, describe, expect, it, vi } from "vitest";
import { specOperation } from "./spec-for-tests";

/**
 * The reads behind a short link (`/v/<vaultId>`), against the calls they
 * really make. A short link's address names no organization, so each read
 * must name its own, and a refusal must end as "nothing there", never as
 * a throw the page cannot word.
 */

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { vaultLinkReads } = await import("./vault-links");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const refused = (status: number) =>
  json({ error: { code: "not_found", message: "no", details: [] } }, status);

const call = (n = 0) => {
  const path = apiFetch.mock.calls[n]?.[0] ?? "";
  const init = apiFetch.mock.calls[n]?.[1];
  return {
    path,
    method: init?.method ?? "GET",
    organization: new Headers(init?.headers).get("X-Organization-Id"),
  };
};
const inSpec = (n = 0) => specOperation(call(n).method, call(n).path);

afterEach(() => {
  apiFetch.mockReset();
});

describe("the reads of a short link", () => {
  it("every read names its organization in the call", async () => {
    apiFetch.mockImplementation(async () =>
      json({ id: "x1", vaultId: "v1", sessionId: "s1", data: [] }),
    );
    await vaultLinkReads.vault("v1", "o1");
    await vaultLinkReads.session("s1", "o1");
    await vaultLinkReads.service("svc1", "o1");
    await vaultLinkReads.requestSession("r1", "v1", "o1");
    expect(apiFetch.mock.calls.map((_, n) => call(n))).toEqual([
      { path: "/v2/vaults/v1", method: "GET", organization: "o1" },
      { path: "/v2/agent-sessions/s1", method: "GET", organization: "o1" },
      { path: "/v2/services/svc1", method: "GET", organization: "o1" },
      { path: "/v2/access-requests/r1", method: "GET", organization: "o1" },
    ]);
    for (let n = 0; n < 4; n += 1) inSpec(n);
  });

  // The API reads a missing organization as the person's active one: the
  // answer would be about an organization the lookup never named.
  it.each(["", "  "])("never sends an empty organization (%j)", async (org) => {
    await expect(vaultLinkReads.vault("v1", org)).rejects.toThrow();
    await expect(vaultLinkReads.session("s1", org)).rejects.toThrow();
    await expect(vaultLinkReads.service("svc1", org)).rejects.toThrow();
    await expect(
      vaultLinkReads.requestSession("r1", "v1", org),
    ).rejects.toThrow();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("escapes an id it puts in a path", async () => {
    apiFetch.mockResolvedValue(json({ id: "a", vaultId: "v1" }));
    await vaultLinkReads.session("a/b?c", "o1");
    expect(call().path).toBe("/v2/agent-sessions/a%2Fb%3Fc");
  });

  it("a vault answers its status, and 0 when there is no answer at all", async () => {
    apiFetch.mockResolvedValueOnce(json({ id: "v1" }));
    expect(await vaultLinkReads.vault("v1", "o1")).toEqual({
      status: 200,
      id: "v1",
    });
    apiFetch.mockResolvedValueOnce(refused(404));
    expect(await vaultLinkReads.vault("v1", "o1")).toEqual({ status: 404 });
    apiFetch.mockRejectedValueOnce(new TypeError("network"));
    expect(await vaultLinkReads.vault("v1", "o1")).toEqual({ status: 0 });
  });

  it.each([403, 404, 500])(
    "a session or service the API answers %i for is null, never a throw",
    async (status) => {
      apiFetch.mockImplementation(async () => refused(status));
      expect(await vaultLinkReads.session("s1", "o1")).toBeNull();
      expect(await vaultLinkReads.service("svc1", "o1")).toBeNull();
    },
  );

  it("a session answers its id and its vault", async () => {
    apiFetch.mockResolvedValue(json({ id: "s1", vaultId: "v9", name: "x" }));
    expect(await vaultLinkReads.session("s1", "o1")).toEqual({
      id: "s1",
      vaultId: "v9",
    });
  });
});

describe("the session of a request a link names", () => {
  it("is the access request's session when its vault is the link's", async () => {
    apiFetch.mockResolvedValue(json({ vaultId: "v1", sessionId: "s1" }));
    expect(await vaultLinkReads.requestSession("r1", "v1", "o1")).toBe("s1");
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("is nothing when the request is on another vault, and no held call is looked for", async () => {
    apiFetch.mockResolvedValue(json({ vaultId: "v2", sessionId: "s1" }));
    expect(await vaultLinkReads.requestSession("r1", "v1", "o1")).toBeNull();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("falls back to a call the gateway holds on that vault when it is no access request (404)", async () => {
    apiFetch.mockResolvedValueOnce(refused(404)).mockResolvedValueOnce(
      json({
        data: [
          { id: "other", sessionId: "s8" },
          { id: "r1", sessionId: "s9" },
        ],
        nextCursor: null,
        truncated: false,
      }),
    );
    expect(await vaultLinkReads.requestSession("r1", "v1", "o1")).toBe("s9");
    expect(call(1)).toEqual({
      path: "/v2/approvals?vault=v1",
      method: "GET",
      organization: "o1",
    });
    inSpec(1);
  });

  it("is nothing when no held call has that id, or the held calls cannot be read", async () => {
    apiFetch
      .mockResolvedValueOnce(refused(404))
      .mockResolvedValueOnce(
        json({ data: [], nextCursor: null, truncated: false }),
      );
    expect(await vaultLinkReads.requestSession("r1", "v1", "o1")).toBeNull();
    apiFetch
      .mockResolvedValueOnce(refused(404))
      .mockResolvedValueOnce(refused(500));
    expect(await vaultLinkReads.requestSession("r1", "v1", "o1")).toBeNull();
  });

  // A 500 or a dropped call says nothing about what the id is. Passing on
  // would open the Overview of a real request with nothing said.
  it.each([500, 403])(
    "does not take a %i for 'not an access request'",
    async (status) => {
      apiFetch.mockResolvedValue(refused(status));
      await expect(
        vaultLinkReads.requestSession("r1", "v1", "o1"),
      ).rejects.toThrow();
      expect(apiFetch).toHaveBeenCalledTimes(1);
    },
  );

  it("does not take a dropped call for 'not an access request'", async () => {
    apiFetch.mockRejectedValue(new TypeError("network"));
    await expect(
      vaultLinkReads.requestSession("r1", "v1", "o1"),
    ).rejects.toThrow();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });
});
