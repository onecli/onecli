import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The control plane's client for the gateway's held approvals: every call
// goes through the gateway's door for the api, what travels on it, how each
// answer is read, and what a call answers where the door is not set up.

// Built here, 32 characters (the door's floor), so no key-shaped literal
// sits in the file.
const SECRET = "internal".repeat(4);

const env = vi.hoisted(() => ({
  secret: "",
  privateUrl: null as string | null,
}));
vi.mock("../lib/env", () => ({
  getGatewayPrivateUrl: () => env.privateUrl,
  get GATEWAY_INTERNAL_SECRET() {
    return env.secret;
  },
}));

const {
  NO_GATEWAY_DOOR_MESSAGE,
  decideApprovalAtGateway,
  GatewayRefusedPersonError,
  listPendingApprovalsAtGateway,
  requireGatewayDoor,
} = await import("./gateway-approvals");
const { ServiceError } = await import("./errors");

type FetchArgs = [url: string, init: RequestInit];
const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>();

/** Every outgoing call, with its headers as plain lower-case pairs. */
const calls = () =>
  fetchMock.mock.calls.map(([url, init]) => ({
    url,
    method: init.method,
    redirect: init.redirect,
    headers: Object.fromEntries(
      Object.entries(init.headers as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    ),
    body:
      typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : null,
  }));

const actor = () => ({ workspaceId: "ws 1", userId: "user-1" });

const withDoor = () => {
  env.secret = SECRET;
  env.privateUrl = "http://gw-internal";
};

const answer = (status: number, body: unknown = {}) =>
  fetchMock.mockImplementation(
    async () => new Response(JSON.stringify(body), { status }),
  );

/** The refusal of a call that has no door to go through. */
const unavailable = async (call: () => Promise<unknown>) => {
  const error: unknown = await call().then(
    () => null,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ServiceError);
  expect(error).toMatchObject({
    code: "UNAVAILABLE",
    message: NO_GATEWAY_DOOR_MESSAGE,
  });
};

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  env.secret = "";
  env.privateUrl = null;
  answer(200, { requests: [] });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("with a door for the api at the gateway", () => {
  beforeEach(withDoor);

  it("lists by naming the vault and the person, with the secret and no key", async () => {
    answer(200, { requests: [{ id: "ap-1", workspaceId: "ws 1" }, { no: 1 }] });
    const rows = await listPendingApprovalsAtGateway(actor());
    // A row that is not one is dropped, never fatal.
    expect(rows.map((row) => row.id)).toEqual(["ap-1"]);
    expect(calls()).toEqual([
      {
        url: "http://gw-internal/internal/approvals/pending?workspaceId=ws+1&userId=user-1",
        method: "GET",
        redirect: "manual",
        headers: { "x-gateway-secret": SECRET },
        body: null,
      },
    ]);
  });

  it("decides by naming the vault and the person, with the secret and no key", async () => {
    answer(200, { success: true });
    const result = await decideApprovalAtGateway({
      ...actor(),
      approvalId: "ap/1",
      decision: "deny",
    });
    expect(result).toEqual({ outcome: "decided" });
    expect(calls()).toEqual([
      {
        url: "http://gw-internal/internal/approvals/ap%2F1/decision",
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "x-gateway-secret": SECRET,
        },
        body: { workspaceId: "ws 1", userId: "user-1", decision: "deny" },
      },
    ]);
  });

  it("no call carries a key or anything else of the person", async () => {
    await listPendingApprovalsAtGateway(actor());
    answer(200, { success: true });
    await decideApprovalAtGateway({
      ...actor(),
      approvalId: "ap-1",
      decision: "approve",
    });
    expect(calls()).toHaveLength(2);
    for (const call of calls()) {
      expect(call.headers).not.toHaveProperty("authorization");
      expect(call.headers).not.toHaveProperty("cookie");
      expect(call.headers["x-gateway-secret"]).toBe(SECRET);
    }
  });

  it("the secret goes to the internal address and never another", async () => {
    await listPendingApprovalsAtGateway(actor());
    answer(200, { success: true });
    await decideApprovalAtGateway({
      ...actor(),
      approvalId: "ap-1",
      decision: "approve",
    });
    expect(calls()).toHaveLength(2);
    expect(calls().every((c) => c.url.startsWith("http://gw-internal/"))).toBe(
      true,
    );
  });

  it.each([
    [403, "unauthorized"],
    [404, "not_found"],
    [410, "already_settled"],
  ] as const)("reads a decision answered %i as %s", async (status, outcome) => {
    answer(status);
    expect(
      await decideApprovalAtGateway({
        ...actor(),
        approvalId: "ap-1",
        decision: "approve",
      }),
    ).toEqual({ outcome });
  });

  it.each([401, 400, 302, 500, 503])(
    "a decision answered %i is the door failing, never an answer about the person, and it is not tried again",
    async (status) => {
      answer(status);
      await expect(
        decideApprovalAtGateway({
          ...actor(),
          approvalId: "ap-1",
          decision: "approve",
        }),
      ).rejects.toThrow(`HTTP ${String(status)}`);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("a list answered 403 is the gateway refusing the person, and it is not tried again", async () => {
    answer(403);
    await expect(listPendingApprovalsAtGateway(actor())).rejects.toBeInstanceOf(
      GatewayRefusedPersonError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([401, 302, 503])(
    "a list answered %i fails, and it is not tried again",
    async (status) => {
      answer(status);
      await expect(listPendingApprovalsAtGateway(actor())).rejects.toThrow(
        `HTTP ${String(status)}`,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("the door is there for a caller that asks first", () => {
    expect(requireGatewayDoor()).toEqual({
      origin: "http://gw-internal",
      secret: SECRET,
    });
  });
});

describe("with no door", () => {
  const NO_DOOR = [
    ["no secret", { secret: "", privateUrl: "http://gw-internal" }],
    ["a blank secret", { secret: "   ", privateUrl: "http://gw-internal" }],
    [
      "a secret under 32 characters",
      { secret: SECRET.slice(1), privateUrl: "http://gw-internal" },
    ],
    ["no address the secret may go to", { secret: SECRET, privateUrl: null }],
    ["neither", { secret: "", privateUrl: null }],
  ] as const;

  it.each(NO_DOOR)(
    "%s: a list is refused as unavailable, and nothing is sent",
    async (_, set) => {
      env.secret = set.secret;
      env.privateUrl = set.privateUrl;
      await unavailable(() => listPendingApprovalsAtGateway(actor()));
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(NO_DOOR)(
    "%s: a decision is refused as unavailable, and nothing is sent",
    async (_, set) => {
      env.secret = set.secret;
      env.privateUrl = set.privateUrl;
      await unavailable(() =>
        decideApprovalAtGateway({
          ...actor(),
          approvalId: "ap-1",
          decision: "approve",
        }),
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(NO_DOOR)("%s: asking for the door first refuses too", (_, set) => {
    env.secret = set.secret;
    env.privateUrl = set.privateUrl;
    expect(() => requireGatewayDoor()).toThrow(NO_GATEWAY_DOOR_MESSAGE);
  });

  it("the refusal names the two settings and no value", () => {
    env.secret = SECRET.slice(1);
    env.privateUrl = "http://gw-internal";
    expect(NO_GATEWAY_DOOR_MESSAGE).toContain("GATEWAY_INTERNAL_URL");
    expect(NO_GATEWAY_DOOR_MESSAGE).toContain("GATEWAY_INTERNAL_SECRET");
    expect(NO_GATEWAY_DOOR_MESSAGE).toContain("32 characters");
    expect(NO_GATEWAY_DOOR_MESSAGE).not.toContain(env.secret);
    expect(NO_GATEWAY_DOOR_MESSAGE).not.toContain("gw-internal");
  });

  it("the same call goes through once the door is set up", async () => {
    await unavailable(() => listPendingApprovalsAtGateway(actor()));
    withDoor();
    answer(200, { requests: [{ id: "ap-1" }] });
    const rows = await listPendingApprovalsAtGateway(actor());
    expect(rows.map((row) => row.id)).toEqual(["ap-1"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
