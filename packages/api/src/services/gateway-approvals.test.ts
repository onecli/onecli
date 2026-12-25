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
  GatewayRefusedSessionError,
  cancelApprovalAtGateway,
  listPendingApprovalsAtGateway,
  listSessionApprovalsAtGateway,
  readApprovalOutcomeAtGateway,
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

const session = () => ({ workspaceId: "ws 1", sessionId: "sess 1" });

/** The three calls made in a session's name, each with what it answers. */
const SESSION_CALLS = [
  ["a session's list", () => listSessionApprovalsAtGateway(session())],
  [
    "an outcome",
    () =>
      readApprovalOutcomeAtGateway({
        ...session(),
        approvalId: "ap-1",
        waitSeconds: 0,
      }),
  ],
  [
    "a cancel",
    () => cancelApprovalAtGateway({ ...session(), approvalId: "ap-1" }),
  ],
] as const;

const outcomeOf = (more: Record<string, unknown> = {}) => ({
  id: "ap-1",
  state: "waiting",
  method: "POST",
  host: "api.example.com",
  path: "/v1/things",
  createdAt: "2026-01-01T00:00:00Z",
  expiresAt: "2026-01-01T00:15:00Z",
  answer: null,
  readAgain: false,
  ...more,
});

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

  it("passes on the approval of a command", async () => {
    answer(200, { success: true });
    expect(
      await decideApprovalAtGateway({
        ...actor(),
        approvalId: "ap-1",
        decision: "approve_command",
      }),
    ).toEqual({ outcome: "decided" });
    expect(calls()[0]?.body).toEqual({
      workspaceId: "ws 1",
      userId: "user-1",
      decision: "approve_command",
    });
  });

  it("a decision answered 409 no_command says the call has no command", async () => {
    answer(409, { error: "no_command" });
    expect(
      await decideApprovalAtGateway({
        ...actor(),
        approvalId: "ap-1",
        decision: "approve_command",
      }),
    ).toEqual({ outcome: "no_command" });
  });

  it("a decision answered 409 command_only says the call was not kept", async () => {
    answer(409, { error: "command_only" });
    expect(
      await decideApprovalAtGateway({
        ...actor(),
        approvalId: "ap-1",
        decision: "approve",
      }),
    ).toEqual({ outcome: "command_only" });
  });

  it.each([{ error: "other" }, {}, "no_command"])(
    "a decision answered 409 with %j is the door failing",
    async (body) => {
      answer(409, body);
      await expect(
        decideApprovalAtGateway({
          ...actor(),
          approvalId: "ap-1",
          decision: "approve_command",
        }),
      ).rejects.toThrow("HTTP 409");
    },
  );

  it("reads the command a waiting call came from, and none from a row that gives it badly", async () => {
    answer(200, {
      requests: [
        { id: "cmd", command: "gh pr list" },
        { id: "longest", command: "x".repeat(512) },
        { id: "none", command: null },
        { id: "older-gateway" },
        { id: "too-long", command: "x".repeat(513) },
        { id: "empty", command: "" },
        { id: "odd", command: { text: "gh pr list" } },
      ],
    });
    const rows = await listPendingApprovalsAtGateway(actor());
    expect(rows.map(({ id, command }) => [id, command ?? null])).toEqual([
      ["cmd", "gh pr list"],
      ["longest", "x".repeat(512)],
      ["none", null],
      ["older-gateway", null],
      ["too-long", null],
      ["empty", null],
      ["odd", null],
    ]);
  });

  it("reads a call the gateway could not keep as command only, and never one with no command", async () => {
    answer(200, {
      requests: [
        { id: "only", command: "git push", kept: true, commandOnly: true },
        { id: "kept", command: "gh pr list", kept: true, commandOnly: false },
        { id: "older-gateway", command: "gh pr list" },
        { id: "odd", command: "gh pr list", commandOnly: "yes" },
        { id: "no-command", commandOnly: true },
        { id: "bad-command", command: "", commandOnly: true },
      ],
    });
    const rows = await listPendingApprovalsAtGateway(actor());
    expect(rows.map(({ id, commandOnly }) => [id, commandOnly])).toEqual([
      ["only", true],
      ["kept", false],
      ["older-gateway", false],
      ["odd", false],
      ["no-command", false],
      ["bad-command", false],
    ]);
  });

  it("reads whether a call only reads from the gateway's own word, and never for one with no command", async () => {
    answer(200, {
      requests: [
        // A Git fetch is a POST, and it only reads.
        {
          id: "fetch",
          method: "POST",
          command: "git fetch",
          commandReadsOnly: true,
        },
        // A GET the gateway judged to act.
        {
          id: "acts",
          method: "GET",
          command: "aws s3 rm",
          commandReadsOnly: false,
        },
        { id: "older-gateway", method: "GET", command: "gh pr list" },
        { id: "odd", command: "gh pr list", commandReadsOnly: "yes" },
        { id: "no-command", method: "GET", commandReadsOnly: true },
      ],
    });
    const rows = await listPendingApprovalsAtGateway(actor());
    expect(
      rows.map(({ id, commandReadsOnly }) => [id, commandReadsOnly]),
    ).toEqual([
      ["fetch", true],
      ["acts", false],
      ["older-gateway", false],
      ["odd", false],
      ["no-command", false],
    ]);
  });

  it("a late approval of a command is settled, as a late approve is", async () => {
    answer(410, { error: "approval_expired" });
    expect(
      await decideApprovalAtGateway({
        ...actor(),
        approvalId: "ap-1",
        decision: "approve_command",
      }),
    ).toEqual({ outcome: "already_settled" });
  });

  it("reads the outcome of a call whose command was approved", async () => {
    answer(200, outcomeOf({ state: "command_approved" }));
    const outcome = await readApprovalOutcomeAtGateway({
      ...session(),
      approvalId: "ap-1",
      waitSeconds: 0,
    });
    expect(outcome).toMatchObject({
      state: "command_approved",
      answer: null,
      readAgain: false,
    });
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

  it("reads how a waiting call stands, and a row that does not say is a held call that waits", async () => {
    answer(200, {
      requests: [
        {
          id: "kept",
          kept: true,
          state: "sending",
          sendFailure: "unreachable",
        },
        { id: "older-gateway" },
        { id: "odd", kept: "yes", state: "flying", sendFailure: "lost" },
      ],
    });
    const rows = await listPendingApprovalsAtGateway(actor());
    expect(
      rows.map(({ id, kept, state, sendFailure }) => ({
        id,
        kept,
        state,
        sendFailure,
      })),
    ).toEqual([
      { id: "kept", kept: true, state: "sending", sendFailure: "unreachable" },
      { id: "older-gateway", kept: false, state: "waiting", sendFailure: null },
      { id: "odd", kept: false, state: "waiting", sendFailure: null },
    ]);
  });

  it("reads canonical displayDetails from the gateway and ignores malformed values", async () => {
    answer(200, {
      requests: [
        {
          id: "with-display",
          displayDetails: [{ label: "Amount", text: "100 → 900" }],
        },
        { id: "older-gateway" },
        { id: "odd", displayDetails: [{ label: "Bad", value: "wrong-key" }] },
      ],
    });
    const rows = await listPendingApprovalsAtGateway(actor());
    expect(
      rows.map(({ id, displayDetails }) => [id, displayDetails ?? null]),
    ).toEqual([
      ["with-display", [{ label: "Amount", text: "100 → 900" }]],
      ["older-gateway", null],
      ["odd", null],
    ]);
  });

  it("lists a session's calls by naming the vault and the session, and no person", async () => {
    answer(200, { requests: [{ id: "ap-1", kept: true }, { no: 1 }] });
    const rows = await listSessionApprovalsAtGateway(session());
    expect(rows.map((row) => row.id)).toEqual(["ap-1"]);
    expect(calls()).toEqual([
      {
        url: "http://gw-internal/internal/approvals/session?workspaceId=ws+1&sessionId=sess+1",
        method: "GET",
        redirect: "manual",
        headers: { "x-gateway-secret": SECRET },
        body: null,
      },
    ]);
  });

  it("reads an outcome by naming the vault, the session and the wait", async () => {
    const answered = outcomeOf({
      state: "answered",
      answer: {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "ok",
        bodyEncoding: "utf8",
        bodyKept: true,
      },
    });
    answer(200, answered);
    expect(
      await readApprovalOutcomeAtGateway({
        ...session(),
        approvalId: "ap/1",
        waitSeconds: 30,
      }),
    ).toEqual(answered);
    expect(calls()).toEqual([
      {
        url: "http://gw-internal/internal/approvals/ap%2F1/outcome?workspaceId=ws+1&sessionId=sess+1&wait=30",
        method: "GET",
        redirect: "manual",
        headers: { "x-gateway-secret": SECRET },
        body: null,
      },
    ]);
  });

  it.each([true, false])(
    "passes on whether the answer is read again: %s",
    async (readAgain) => {
      answer(200, outcomeOf({ state: "answered", readAgain }));
      const outcome = await readApprovalOutcomeAtGateway({
        ...session(),
        approvalId: "ap-1",
        waitSeconds: 0,
      });
      expect(outcome?.readAgain).toBe(readAgain);
    },
  );

  it("an outcome the gateway has none of is null", async () => {
    answer(404);
    expect(
      await readApprovalOutcomeAtGateway({
        ...session(),
        approvalId: "ap-1",
        waitSeconds: 0,
      }),
    ).toBeNull();
  });

  it.each([
    ["a state it does not know", outcomeOf({ state: "flying" })],
    ["no times", { ...outcomeOf(), createdAt: undefined }],
    ["no word on reading it again", { ...outcomeOf(), readAgain: undefined }],
    [
      "a word on reading it again that is not a flag",
      outcomeOf({ readAgain: "yes" }),
    ],
    [
      "an answer that is not one",
      outcomeOf({ state: "answered", answer: { status: "ok" } }),
    ],
  ])("an outcome with %s is a failure, never a guess", async (_, body) => {
    answer(200, body);
    await expect(
      readApprovalOutcomeAtGateway({
        ...session(),
        approvalId: "ap-1",
        waitSeconds: 0,
      }),
    ).rejects.toThrow();
  });

  it("cancels by naming the vault and the session", async () => {
    answer(200, { cancelled: "now" });
    expect(
      await cancelApprovalAtGateway({ ...session(), approvalId: "ap/1" }),
    ).toBe("now");
    expect(calls()).toEqual([
      {
        url: "http://gw-internal/internal/approvals/ap%2F1?workspaceId=ws+1&sessionId=sess+1",
        method: "DELETE",
        redirect: "manual",
        headers: { "x-gateway-secret": SECRET },
        body: null,
      },
    ]);
  });

  it("a cancel of a call cancelled before says so", async () => {
    answer(200, { cancelled: "already" });
    expect(
      await cancelApprovalAtGateway({ ...session(), approvalId: "ap-1" }),
    ).toBe("already");
  });

  it("a cancel that dropped a kept answer says so", async () => {
    answer(200, { cancelled: "dropped" });
    expect(
      await cancelApprovalAtGateway({ ...session(), approvalId: "ap-1" }),
    ).toBe("dropped");
  });

  it.each([
    ["nothing", {}],
    ["another word", { cancelled: "yes" }],
    ["a flag", { cancelled: true }],
  ])("a cancel answered 200 with %s is a failure", async (_, body) => {
    answer(200, body);
    await expect(
      cancelApprovalAtGateway({ ...session(), approvalId: "ap-1" }),
    ).rejects.toThrow();
  });

  it.each([
    [404, "not_found"],
    // An id that is a word of the gateway's own paths, such as `pending`.
    [405, "not_found"],
    [409, "settled"],
  ] as const)("reads a cancel answered %i as %s", async (status, result) => {
    answer(status);
    expect(
      await cancelApprovalAtGateway({ ...session(), approvalId: "ap-1" }),
    ).toBe(result);
  });

  it.each(SESSION_CALLS)(
    "%s answered 403 is the gateway refusing the session, and it is not tried again",
    async (_, call) => {
      answer(403);
      await expect(call()).rejects.toBeInstanceOf(GatewayRefusedSessionError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(SESSION_CALLS)(
    "%s answered 401, 302 or 503 fails, and it is not tried again",
    async (_, call) => {
      for (const status of [401, 302, 503]) {
        fetchMock.mockClear();
        answer(status);
        await expect(call()).rejects.toThrow(`HTTP ${String(status)}`);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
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

  it.each(NO_DOOR)(
    "%s: every call in a session's name is refused as unavailable, and nothing is sent",
    async (_, set) => {
      env.secret = set.secret;
      env.privateUrl = set.privateUrl;
      for (const [, call] of SESSION_CALLS) await unavailable(call);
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
