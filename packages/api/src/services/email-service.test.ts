import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `internal` mail (the team's own inbox): no one-click unsubscribe, and no
// bad-email check. Either would let one click, a link scanner or a single
// bounce stop every Help message for good.

const state = vi.hoisted(() => ({
  badEmails: [] as string[],
  payloads: [] as Array<Record<string, unknown>>,
}));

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

const { sendEmail } = await import("./email-service");

const TEAM = "team@onecli.sh";
const mail = {
  from: `OneCLI <${TEAM}>`,
  replyTo: "ada@example.test",
  to: TEAM,
};

beforeEach(() => {
  state.badEmails = [];
  state.payloads = [];
  vi.stubEnv("UNSUBSCRIBE_TOKEN_SECRET", "email-service-test-secret");
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    state.payloads.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ id: "re-1" }), { status: 200 });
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
