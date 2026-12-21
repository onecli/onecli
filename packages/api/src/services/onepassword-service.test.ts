import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => {
  class RateLimitExceededError extends Error {}
  return { createClient: vi.fn(), RateLimitExceededError };
});

vi.mock("@1password/sdk", () => ({
  createClient: sdk.createClient,
  RateLimitExceededError: sdk.RateLimitExceededError,
}));

import { ServiceError } from "./errors";
import {
  getItemFields,
  listItems,
  listVaults,
  resolveSecret,
  validateToken,
} from "./onepassword-service";

const fakeClient = (overrides: {
  resolve?: () => Promise<string>;
  list?: () => Promise<{ id: string; title: string }[]>;
}) => ({
  secrets: { resolve: vi.fn(overrides.resolve ?? (async () => "value")) },
  vaults: { list: vi.fn(overrides.list ?? (async () => [])) },
  items: {
    list: vi.fn(async () => {
      throw new sdk.RateLimitExceededError("limited");
    }),
    get: vi.fn(async () => {
      throw new sdk.RateLimitExceededError("limited");
    }),
  },
});

const rateLimited = () => new sdk.RateLimitExceededError("limited");

const codeOf = async (call: Promise<unknown>): Promise<string> => {
  const err: unknown = await call.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof ServiceError)) throw new Error("expected a refusal");
  return err.code;
};

// Each test uses its own token: SDK clients are kept per token for the
// life of the module.
let n = 0;
const nextToken = () => `token-${++n}`;

describe("onepassword-service", () => {
  beforeEach(() => {
    sdk.createClient.mockReset();
  });

  it("answers a 1Password rate limit as RATE_LIMITED, not a refusal", async () => {
    sdk.createClient.mockResolvedValue(
      fakeClient({
        resolve: async () => {
          throw rateLimited();
        },
        list: async () => {
          throw rateLimited();
        },
      }),
    );
    const token = nextToken();
    expect(await codeOf(resolveSecret(token, "op://v/i/f"))).toBe(
      "RATE_LIMITED",
    );
    expect(await codeOf(validateToken(token))).toBe("RATE_LIMITED");
    expect(await codeOf(listVaults(token))).toBe("RATE_LIMITED");
    expect(await codeOf(listItems(token, "v"))).toBe("RATE_LIMITED");
    expect(await codeOf(getItemFields(token, "v", "i"))).toBe("RATE_LIMITED");
  });

  it("answers any other failure as BAD_REQUEST", async () => {
    sdk.createClient.mockResolvedValue(
      fakeClient({
        resolve: async () => {
          throw new Error("no such item");
        },
      }),
    );
    expect(await codeOf(resolveSecret(nextToken(), "op://v/i/f"))).toBe(
      "BAD_REQUEST",
    );
  });

  it("answers a rate-limited sign-in as RATE_LIMITED and does not keep it", async () => {
    sdk.createClient.mockRejectedValueOnce(rateLimited());
    const token = nextToken();
    expect(await codeOf(resolveSecret(token, "op://v/i/f"))).toBe(
      "RATE_LIMITED",
    );
    sdk.createClient.mockResolvedValueOnce(fakeClient({}));
    await expect(resolveSecret(token, "op://v/i/f")).resolves.toBe("value");
    expect(sdk.createClient).toHaveBeenCalledTimes(2);
  });

  it("signs in once for calls that arrive together", async () => {
    let signIn: (client: unknown) => void = () => {};
    sdk.createClient.mockReturnValueOnce(
      new Promise((resolve) => {
        signIn = resolve;
      }),
    );
    const token = nextToken();
    const calls = [1, 2, 3].map(() => resolveSecret(token, "op://v/i/f"));
    signIn(fakeClient({}));
    await expect(Promise.all(calls)).resolves.toEqual([
      "value",
      "value",
      "value",
    ]);
    expect(sdk.createClient).toHaveBeenCalledTimes(1);
  });

  it("keeps the client when a token check is rate limited, and drops it when refused", async () => {
    const token = nextToken();
    const list = vi
      .fn<() => Promise<{ id: string; title: string }[]>>()
      .mockRejectedValueOnce(rateLimited())
      .mockRejectedValueOnce(new Error("unauthorized"));
    sdk.createClient.mockResolvedValue(fakeClient({ list }));

    expect(await codeOf(validateToken(token))).toBe("RATE_LIMITED");
    expect(await codeOf(validateToken(token))).toBe("BAD_REQUEST");
    expect(sdk.createClient).toHaveBeenCalledTimes(1);

    await validateToken(token);
    expect(sdk.createClient).toHaveBeenCalledTimes(2);
  });
});
