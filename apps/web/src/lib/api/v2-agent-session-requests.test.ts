import { afterEach, describe, expect, it, vi } from "vitest";
import {
  approveSessionRequestBodySchema,
  verifySessionRequestBodySchema,
} from "@onecli/api/lib/openapi/agent-session-requests";
import { specOperation } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { approve, deny, services, vaults, verify } =
  await import("./v2-agent-session-requests");

const CODE = "KTRM-DQWX";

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

/** The code is in the body only: never in an address, a query or a header. */
const codeOnlyInBody = (n = 0) => {
  expect(call(n).path).not.toContain(CODE);
  expect([...call(n).headers.values()].join(" ")).not.toContain(CODE);
};

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2 agent session requests client, the person's side", () => {
  it("looks a code up in the organization the person picked", async () => {
    apiFetch.mockResolvedValue(json({ id: "sr1" }));
    await verify(CODE, "org-1");
    expect(call().method).toBe("POST");
    expect(call().path).toBe("/v2/agent-session-requests/verify");
    expect(call().body).toEqual({ userCode: CODE });
    expect(verifySessionRequestBodySchema.safeParse(call().body).success).toBe(
      true,
    );
    expect(call().headers.get("X-Organization-Id")).toBe("org-1");
    codeOnlyInBody();
    inSpec();
  });

  it("approves with the code and what the session is given, in one body", async () => {
    const given = { vaultId: "v1", services: ["s1"], expiresIn: 3600 };
    apiFetch.mockResolvedValue(json({ id: "sr1" }));
    await approve("sr/1", CODE, given, "org-1");
    expect(call().method).toBe("POST");
    expect(call().path).toBe("/v2/agent-session-requests/sr%2F1/approve");
    expect(call().body).toEqual({ userCode: CODE, ...given });
    expect(approveSessionRequestBodySchema.safeParse(call().body).success).toBe(
      true,
    );
    expect(call().headers.get("X-Organization-Id")).toBe("org-1");
    codeOnlyInBody();
    inSpec();
  });

  it("denies with the code alone", async () => {
    apiFetch.mockResolvedValue(json({ id: "sr1" }));
    await deny("sr/1", CODE, "org-1");
    expect(call().method).toBe("POST");
    expect(call().path).toBe("/v2/agent-session-requests/sr%2F1/deny");
    expect(call().body).toEqual({ userCode: CODE });
    expect(call().headers.get("X-Organization-Id")).toBe("org-1");
    codeOnlyInBody();
    inSpec();
  });

  it("reads the vaults to pick from in that organization", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await vaults("org-2");
    expect(call().method).toBe("GET");
    expect(call().url.pathname).toBe("/v2/vaults");
    expect(call().headers.get("X-Organization-Id")).toBe("org-2");
    inSpec();
  });

  it("reads a vault's services to tick from in that organization", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await services("v/1", "org-2");
    expect(call().method).toBe("GET");
    expect(call().url.pathname).toBe("/v2/vaults/v%2F1/services");
    expect(call().headers.get("X-Organization-Id")).toBe("org-2");
    inSpec();
  });

  // The API reads an empty organization as the person's default one: the
  // code would be looked up, and a session started, where nobody picked.
  it.each(["", "  "])(
    "sends nothing for an empty organization (%j)",
    async (org) => {
      const calls = [
        () => verify(CODE, org),
        () => approve("sr1", CODE, { vaultId: "v1", services: "all" }, org),
        () => deny("sr1", CODE, org),
        () => vaults(org),
        () => services("v1", org),
      ];
      for (const one of calls)
        await expect((async () => one())()).rejects.toThrow(
          "No organization to ask in.",
        );
      expect(apiFetch).not.toHaveBeenCalled();
    },
  );
});
