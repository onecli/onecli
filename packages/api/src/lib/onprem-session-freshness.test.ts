import { beforeEach, describe, expect, it, vi } from "vitest";
import { APIError } from "better-auth/api";

const getSession = vi.fn();
const verifyPassword = vi.fn();

vi.mock("./better-auth", () => ({
  getOnpremAuth: () => ({ api: { getSession, verifyPassword } }),
}));
vi.mock("@onecli/db", () => ({
  db: {
    account: { findFirst: vi.fn(async () => ({ id: "acc_1" })) },
    session: { update: vi.fn(async () => ({})), findUnique: vi.fn() },
  },
}));

const {
  onpremSessionFreshness,
  resetConfirmFailures,
  trackedConfirmSessions,
  CONFIRM_MAX_FAILURES,
  CONFIRM_MAX_TRACKED,
} = await import("./onprem-session-freshness");

const { db } = await import("@onecli/db");
const request = new Request("http://localhost/v2/session/confirmation");
const asSession = (id: string) =>
  getSession.mockResolvedValue({ session: { id }, user: { id: "user_1" } });

beforeEach(() => {
  resetConfirmFailures();
  getSession.mockReset();
  verifyPassword.mockReset();
});

describe("onprem confirm limit", () => {
  it("stops a session after 5 wrong passwords, and a right one clears it", async () => {
    asSession("sess_1");
    verifyPassword.mockRejectedValue(new APIError("UNAUTHORIZED"));
    for (let i = 0; i < CONFIRM_MAX_FAILURES; i += 1) {
      expect(await onpremSessionFreshness.confirm(request, "nope")).toBe(
        "wrong_password",
      );
    }
    expect(await onpremSessionFreshness.confirm(request, "nope")).toBe(
      "too_many_attempts",
    );
    resetConfirmFailures();
    verifyPassword.mockResolvedValue({ status: true });
    expect(await onpremSessionFreshness.confirm(request, "right")).toBe(
      "confirmed",
    );
    expect(trackedConfirmSessions()).toBe(0);
  });

  it("never tracks more than the cap of sessions", async () => {
    verifyPassword.mockRejectedValue(new APIError("UNAUTHORIZED"));
    for (let i = 0; i < CONFIRM_MAX_TRACKED + 5; i += 1) {
      asSession(`sess_${i}`);
      await onpremSessionFreshness.confirm(request, "nope");
    }
    expect(trackedConfirmSessions()).toBe(CONFIRM_MAX_TRACKED);
  });

  it("no session is not counted", async () => {
    getSession.mockResolvedValue(null);
    expect(await onpremSessionFreshness.confirm(request, "x")).toBe(
      "unsupported",
    );
    expect(trackedConfirmSessions()).toBe(0);
  });
});

describe("onprem last confirmed", () => {
  const signedInAt = new Date("2026-11-30T10:00:00.000Z");
  const row = (reauthenticatedAt: Date | null) =>
    vi.mocked(db.session.findUnique).mockResolvedValue({
      createdAt: signedInAt,
      reauthenticatedAt,
    } as never);

  it("counts the sign-in itself, so a person who just signed in is not asked again", async () => {
    asSession("sess_1");
    row(null);
    expect(await onpremSessionFreshness.lastConfirmedAt(request)).toEqual(
      signedInAt,
    );
    expect(db.session.findUnique).toHaveBeenCalledWith({
      where: { id: "sess_1" },
      select: { createdAt: true, reauthenticatedAt: true },
    });
  });

  it("takes a later password check over the sign-in", async () => {
    asSession("sess_1");
    const later = new Date("2026-11-30T11:00:00.000Z");
    row(later);
    expect(await onpremSessionFreshness.lastConfirmedAt(request)).toEqual(
      later,
    );
  });

  it("is null with no session or no row, so the check fails closed", async () => {
    getSession.mockResolvedValue(null);
    expect(await onpremSessionFreshness.lastConfirmedAt(request)).toBeNull();
    asSession("sess_gone");
    vi.mocked(db.session.findUnique).mockResolvedValue(null);
    expect(await onpremSessionFreshness.lastConfirmedAt(request)).toBeNull();
  });

  it("fails closed when the session cannot be read, and says so in the log", async () => {
    const { logger } = await import("./logger");
    const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
    getSession.mockRejectedValue(new Error("Prisma schema mismatch\n  user.x"));

    expect(await onpremSessionFreshness.lastConfirmedAt(request)).toBeNull();
    expect(await onpremSessionFreshness.confirm(request, "pw")).toBe(
      "unsupported",
    );
    expect(logged).toHaveBeenCalledTimes(2);
    expect(logged.mock.calls[0]?.[0]).toMatchObject({
      reason: "Prisma schema mismatch",
    });
    logged.mockRestore();
  });
});
