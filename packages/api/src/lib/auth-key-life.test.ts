import { describe, expect, it } from "vitest";
import {
  AUTH_KEY_IDLE_DAYS,
  authKeyStands,
  liveAuthKeyWhere,
} from "./auth-key-life";

const NOW = new Date("2026-12-20T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

describe("a key's life", () => {
  it("a key with an end works until it, not after", () => {
    const key = { lastUsedAt: null, createdAt: daysAgo(400) };
    expect(
      authKeyStands({ ...key, expiresAt: new Date(NOW.getTime() + 1) }, NOW),
    ).toBe(true);
    expect(authKeyStands({ ...key, expiresAt: NOW }, NOW)).toBe(false);
  });

  it("a key with no end works while it is used", () => {
    expect(
      authKeyStands(
        { expiresAt: null, lastUsedAt: daysAgo(1), createdAt: daysAgo(400) },
        NOW,
      ),
    ).toBe(true);
    expect(
      authKeyStands(
        {
          expiresAt: null,
          lastUsedAt: daysAgo(AUTH_KEY_IDLE_DAYS - 1),
          createdAt: daysAgo(400),
        },
        NOW,
      ),
    ).toBe(true);
  });

  it("a key with no end stops after 90 days unused", () => {
    expect(AUTH_KEY_IDLE_DAYS).toBe(90);
    expect(
      authKeyStands(
        {
          expiresAt: null,
          lastUsedAt: daysAgo(AUTH_KEY_IDLE_DAYS),
          createdAt: daysAgo(400),
        },
        NOW,
      ),
    ).toBe(false);
  });

  it("a key never used counts from when it was made", () => {
    const never = { expiresAt: null, lastUsedAt: null };
    expect(authKeyStands({ ...never, createdAt: daysAgo(89) }, NOW)).toBe(true);
    expect(authKeyStands({ ...never, createdAt: daysAgo(90) }, NOW)).toBe(
      false,
    );
  });

  it("the query says the same rule, in an AND of its own", () => {
    const idle = daysAgo(AUTH_KEY_IDLE_DAYS);
    expect(liveAuthKeyWhere(NOW)).toEqual({
      revokedAt: null,
      AND: [
        {
          OR: [
            { expiresAt: { gt: NOW } },
            { expiresAt: null, lastUsedAt: { gt: idle } },
            { expiresAt: null, lastUsedAt: null, createdAt: { gt: idle } },
          ],
        },
      ],
    });
  });
});
