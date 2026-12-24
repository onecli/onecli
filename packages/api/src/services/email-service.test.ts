import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `internal` mail (the team's own inbox): no one-click unsubscribe, and no
// bad-email check. Either would let one click, a link scanner or a single
// bounce stop every Help message for good.

const state = vi.hoisted(() => ({
  badEmails: [] as string[],
  payloads: [] as Array<Record<string, unknown>>,
  headers: [] as Headers[],
  answer: { status: 200, body: { id: "re-1" } as Record<string, unknown> },
}));

const log = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("../lib/logger", () => ({ logger: log }));

vi.mock("../lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/env")>()),
  RESEND_API_KEY: "re_test",
}));

vi.mock("@onecli/db", () => ({
  db: {
    resendBadEmail: {
      findFirst: async (args: { where: { email: string } }) =>
        state.badEmails.includes(args.where.email) ? { id: "bad-1" } : null,
    },
    resendWebhook: {
      findFirst: async () => null,
      create: async () => ({}),
    },
  },
}));

const { deliverEmail, sendEmail } = await import("./email-service");

const TEAM = "team@onecli.sh";
const mail = {
  from: `OneCLI <${TEAM}>`,
  replyTo: "ada@example.test",
  to: TEAM,
};

beforeEach(() => {
  state.badEmails = [];
  state.payloads = [];
  state.headers = [];
  state.answer = { status: 200, body: { id: "re-1" } };
  vi.clearAllMocks();
  vi.stubEnv("UNSUBSCRIBE_TOKEN_SECRET", "email-service-test-secret");
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    state.payloads.push(JSON.parse(String(init.body)));
    state.headers.push(new Headers(init.headers));
    return new Response(JSON.stringify(state.answer.body), {
      status: state.answer.status,
    });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("sendEmail", () => {
  it("adds one-click unsubscribe headers to ordinary mail", async () => {
    await sendEmail({ ...mail, subject: "Hello" });
    expect(state.payloads[0]?.headers).toMatchObject({
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
  });

  it("skips ordinary mail to a blocked address", async () => {
    state.badEmails = [TEAM];
    expect(await sendEmail({ ...mail, subject: "Hello" })).toBeNull();
    expect(state.payloads).toHaveLength(0);
  });

  it("sends internal mail with no unsubscribe header, even to a blocked address", async () => {
    state.badEmails = [TEAM];
    expect(
      await sendEmail({
        ...mail,
        subject: "[Support request]",
        internal: true,
      }),
    ).toBe("re-1");
    expect(state.payloads).toHaveLength(1);
    expect(state.payloads[0]).not.toHaveProperty("headers");
  });
});

describe("deliverEmail", () => {
  it("hands Resend the idempotency key, and none when it was given none", async () => {
    await deliverEmail({ ...mail, subject: "Hello", idempotencyKey: "k/1" });
    await deliverEmail({ ...mail, subject: "Hello" });
    expect(state.headers.map((h) => h.get("Idempotency-Key"))).toEqual([
      "k/1",
      null,
    ]);
  });

  // Resend's error names: https://resend.com/docs/api-reference/errors
  it.each([
    [429, "rate_limit_exceeded", true],
    [500, "application_error", true],
    [409, "concurrent_idempotent_requests", true],
    // The key was used for a mail that went, with other words.
    [409, "invalid_idempotent_request", false],
    [422, "validation_error", false],
    [403, "validation_error", false],
  ])("a %i %s: retryable is %s", async (status, name, retryable) => {
    state.answer = { status, body: { name } };
    expect(await deliverEmail({ ...mail, subject: "Hello" })).toEqual({
      status: "failed",
      retryable,
    });
    expect(await sendEmail({ ...mail, subject: "Hello" })).toBeNull();
  });

  it("names the recipient in no log line, whatever became of the mail", async () => {
    const to = "ada@example.test";
    await deliverEmail({ ...mail, to, subject: "Hello" });
    state.answer = {
      status: 422,
      body: { message: `Invalid \`to\` field: ${to}` },
    };
    await deliverEmail({ ...mail, to, subject: "Hello" });
    state.badEmails = [to];
    expect(await deliverEmail({ ...mail, to, subject: "Hello" })).toEqual({
      status: "skipped",
    });
    const lines = [log.info, log.warn, log.error].flatMap(
      (level) => level.mock.calls,
    );
    expect(lines).toHaveLength(3);
    expect(JSON.stringify(lines)).not.toContain(to);
  });
});
