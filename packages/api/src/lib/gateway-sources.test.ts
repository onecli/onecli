import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "../services/errors";

/**
 * The gateway's door for sources answers in fixed words: whatever the
 * gateway or a provider said (which may repeat a token) never reaches a
 * caller.
 */

const door = vi.hoisted(() => ({ open: true }));
vi.mock("./gateway-door", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-door")>()),
  gatewayDoor: () =>
    door.open ? { origin: "http://gw-internal", secret: "s".repeat(40) } : null,
}));

const WORDS = "provider said: token ops_PLANTED-7c1e is not valid";
const scope = {
  organizationId: "org",
  vaultId: "vault",
  provider: "onepassword",
};

const answer = (status: number, body: unknown) =>
  vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );

const failureOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (err) {
    if (err instanceof ServiceError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
};

describe("gateway-sources", () => {
  beforeEach(() => {
    door.open = true;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("never forwards the gateway's words, for any refusal", async () => {
    const { connectSource, sourceEntries } = await import("./gateway-sources");
    for (const [status, code, expected] of [
      [422, "CONNECTION_REJECTED", "UNPROCESSABLE"],
      [404, "NOT_CONNECTED", "CONFLICT"],
      [404, "NOT_FOUND", "NOT_FOUND"],
      [422, "NOT_SUPPORTED", "UNPROCESSABLE"],
      [429, "RATE_LIMITED", "RATE_LIMITED"],
      [503, "UNAVAILABLE", "UNAVAILABLE"],
      [500, "SOMETHING_NEW", "UNAVAILABLE"],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        answer(status, { error: { code, message: WORDS, details: [WORDS] } }),
      );
      for (const work of [
        connectSource(scope, { serviceAccountToken: "t" }),
        sourceEntries(scope, {}),
      ]) {
        const err = await failureOf(work);
        expect(err.code).toBe(expected);
        expect(JSON.stringify({ ...err, message: err.message })).not.toContain(
          "PLANTED",
        );
      }
    }
  });

  it("an answer that is not the agreed shape is unavailable, not passed on", async () => {
    const { sourceEntries } = await import("./gateway-sources");
    vi.stubGlobal("fetch", answer(200, { entries: [{ value: WORDS }] }));
    const err = await failureOf(sourceEntries(scope, {}));
    expect(err.code).toBe("UNAVAILABLE");
    expect(err.message).not.toContain("PLANTED");
  });

  it("with no door, nothing is sent", async () => {
    door.open = false;
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { sourceStatus } = await import("./gateway-sources");
    expect((await failureOf(sourceStatus(scope))).code).toBe("UNAVAILABLE");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("tells a no from a call whose outcome is unknown", async () => {
    const { connectSource, gatewayChangedNothing } =
      await import("./gateway-sources");
    // The gateway answered: nothing changed.
    for (const [status, code] of [
      [422, "CONNECTION_REJECTED"],
      [404, "NOT_CONNECTED"],
      [429, "RATE_LIMITED"],
    ] as const) {
      vi.stubGlobal("fetch", answer(status, { error: { code } }));
      const err = await failureOf(
        connectSource(scope, { serviceAccountToken: "t" }),
      );
      expect({ code, changedNothing: gatewayChangedNothing(err) }).toEqual({
        code,
        changedNothing: true,
      });
    }
    // No answer, or one that says nothing: the change may stand.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("timed out", "TimeoutError");
      }),
    );
    const timedOut = await failureOf(
      connectSource(scope, { serviceAccountToken: "t" }),
    );
    expect(gatewayChangedNothing(timedOut)).toBe(false);
    vi.stubGlobal("fetch", answer(200, { unexpected: true }));
    const unread = await failureOf(
      connectSource(scope, { serviceAccountToken: "t" }),
    );
    expect(gatewayChangedNothing(unread)).toBe(false);
    expect(gatewayChangedNothing(new Error("anything else"))).toBe(false);
  });
});
