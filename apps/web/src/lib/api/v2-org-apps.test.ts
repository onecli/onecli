import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { list, read, remove, save } = await import("./v2-org-apps");
const { V2ApiError } = await import("./v2-client");

const SUMMARY = {
  provider: "github",
  name: "GitHub",
  icon: "/icons/github.svg",
  darkIcon: null,
  group: null,
  hint: null,
  fields: [
    {
      name: "clientId",
      label: "Client ID",
      description: null,
      placeholder: null,
      isSecret: false,
      options: null,
      defaultValue: null,
      isOptional: false,
    },
  ],
  configured: false,
  enabled: false,
  hasClientSecret: false,
  serverApp: true,
};
const APP = {
  provider: "github",
  configured: true,
  enabled: true,
  settings: { clientId: "Iv1.abc" },
  hasClientSecret: true,
  dependents: { orgConnections: 0, vaultConnections: 2 },
};
const PLANTED = "planted-client-secret-0123456789";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => ({
  path: apiFetch.mock.calls[n]?.[0],
  init: apiFetch.mock.calls[n]?.[1],
});

afterEach(() => {
  // Every call a case made is one the spec has, under the spec's names.
  everyCallInSpec(apiFetch.mock.calls);
  apiFetch.mockReset();
});

describe("/v2/org/apps client", () => {
  it("lists with no query string and no body", async () => {
    apiFetch.mockResolvedValue(json({ data: [SUMMARY], nextCursor: null }));
    const page = await list();
    expect(page).toEqual({ data: [SUMMARY], nextCursor: null });
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(call().path).toBe("/v2/org/apps");
    expect(call().init?.method).toBe("GET");
    expect(call().init?.body).toBeUndefined();
  });

  it("reads one app by its id", async () => {
    apiFetch.mockResolvedValue(json(APP));
    expect(await read("github")).toEqual(APP);
    expect(call().path).toBe("/v2/org/apps/github");
    expect(call().init?.method).toBe("GET");
  });

  it("keeps an id with a slash or a dot inside one path part", async () => {
    apiFetch.mockResolvedValue(json(APP));
    await read("../keys");
    expect(call().path).toBe("/v2/org/apps/..%2Fkeys");
    await remove("a/b?c#d");
    expect(call(1).path).toBe("/v2/org/apps/a%2Fb%3Fc%23d");
  });

  it("saves the fields under `fields`, and nothing else", async () => {
    apiFetch.mockResolvedValue(json(APP));
    const saved = await save("github", {
      clientId: "Iv1.abc",
      clientSecret: PLANTED,
    });
    expect(saved).toEqual(APP);
    expect(call().path).toBe("/v2/org/apps/github");
    expect(call().init?.method).toBe("PUT");
    expect(JSON.parse(String(call().init?.body))).toEqual({
      fields: { clientId: "Iv1.abc", clientSecret: PLANTED },
    });
  });

  it("sends only the fields it was given: a secret left out is not in the body", async () => {
    apiFetch.mockResolvedValue(json(APP));
    await save("github", { clientId: "Iv1.abc" });
    const body = String(call().init?.body);
    expect(JSON.parse(body)).toEqual({ fields: { clientId: "Iv1.abc" } });
    expect(body).not.toContain("clientSecret");
  });

  it("puts what was typed in the body only, never in the path", async () => {
    apiFetch.mockResolvedValue(json(APP));
    await save("github", { clientSecret: PLANTED });
    expect(call().path).not.toContain(PLANTED);
    expect(JSON.stringify(call().init?.headers ?? {})).not.toContain(PLANTED);
  });

  it("removes with DELETE and no body, and answers nothing", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    expect(await remove("github")).toBeUndefined();
    expect(call().path).toBe("/v2/org/apps/github");
    expect(call().init?.method).toBe("DELETE");
    expect(call().init?.body).toBeUndefined();
  });

  it("throws the API's refusal with its status, code and request id", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: {
            code: "forbidden",
            message: "Not allowed.",
            details: [],
            requestId: "req-9",
          },
        },
        403,
      ),
    );
    const error = await read("github").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({
      status: 403,
      code: "forbidden",
      requestId: "req-9",
    });
  });
});
