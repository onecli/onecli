import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { APIError } from "better-auth/api";

// Proof the standalone api-server can authenticate self-hosted browsers: a
// better-auth session becomes the SessionUser shape the auth middleware
// resolves by externalAuthId, and anything short of that is anonymous.
//
// The mapping is what is pinned here; that a REAL better-auth cookie survives
// the round trip is proven against a real database in the `.pg` sibling —
// mocking the library could only ever prove this file agrees with itself.

const SECRET = "test-better-auth-secret-test-better-auth-secret";

/** What the mocked better-auth instance answers with on the next call. */
let sessionResult: unknown = null;
let sessionError: Error | null = null;
let buildError: Error | null = null;

vi.mock("./better-auth", async () => {
  const actual =
    await vi.importActual<typeof import("./better-auth")>("./better-auth");
  return {
    ...actual,
    getOnpremAuth: () => {
      if (buildError) throw buildError;
      return {
        api: {
          getSession: async () => {
            if (sessionError) throw sessionError;
            return sessionResult;
          },
        },
      };
    },
  };
});

const loadProvider = async () => {
  vi.resetModules();
  const mod = await import("./onprem-session-provider");
  return mod.onpremSessionProvider;
};

const request = () => new Request("http://localhost:10256/v1/user");

// The first load of the provider brings the real better-auth with it (the
// mock above keeps the module's other exports): 1.3 to 1.7 s on a quiet
// machine, and past a case's 5 s on a loaded one. It is a one-time cost, 4
// to 10 ms for every load after it, so it is paid here and never in a case.
beforeAll(async () => {
  vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
  await loadProvider();
  vi.unstubAllEnvs();
}, 30_000);

afterEach(() => {
  vi.unstubAllEnvs();
  sessionResult = null;
  sessionError = null;
  buildError = null;
});

describe("onprem session provider", () => {
  it("resolves the identity as externalAuthId, not better-auth's own user id", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    const provider = await loadProvider();

    sessionResult = {
      user: {
        id: "better-auth-row-id",
        email: "user@example.com",
        name: "U",
        emailVerified: true,
        externalAuthId: "ba:external-1",
      },
    };

    // The whole point: downstream (auth middleware, gateway) resolves users by
    // externalAuthId, so returning better-auth's row id would authenticate
    // nobody.
    await expect(provider.getSession(request())).resolves.toEqual({
      id: "ba:external-1",
      email: "user@example.com",
      name: "U",
      emailVerified: true,
    });
  });

  it("a user row with no externalAuthId is not authenticated", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    const provider = await loadProvider();

    sessionResult = {
      user: { id: "row-id", email: "user@example.com", emailVerified: true },
    };

    await expect(provider.getSession(request())).resolves.toBeNull();
  });

  it("no session is anonymous", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    const provider = await loadProvider();

    sessionResult = null;
    await expect(provider.getSession(request())).resolves.toBeNull();
  });

  it("a session read that throws is anonymous, and logged without the request", async () => {
    // The library throws only when it cannot read at all (the database, or
    // since 1.7 a schema mismatch). A Prisma error's later lines can quote
    // the query, whose argument is the session token: never logged.
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    const provider = await loadProvider();
    const { logger } = await import("./logger");
    const logged = vi.spyOn(logger, "error").mockImplementation(() => {});

    sessionError = Object.assign(
      new Error(
        "\nInvalid `prisma.session.findFirst()` invocation:\n{ where: { token: 'the-session-token' } }",
      ),
      { code: "P2024" },
    );
    await expect(provider.getSession(request())).resolves.toBeNull();

    expect(logged).toHaveBeenCalledOnce();
    expect(logged.mock.calls[0]).toEqual([
      {
        errName: "Error",
        errCode: "P2024",
        reason: "Invalid `prisma.session.findFirst()` invocation:",
      },
      "session read failed, treating as anonymous",
    ]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(
      "the-session-token",
    );
    logged.mockRestore();
  });

  it("a session ended while it was being refreshed is anonymous, and not logged", async () => {
    // The library's one refusal of its own: a sign-out racing this read.
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    const provider = await loadProvider();
    const { logger } = await import("./logger");
    const logged = vi.spyOn(logger, "error").mockImplementation(() => {});

    sessionError = new APIError("UNAUTHORIZED", {
      message: "Failed to get session",
    });
    await expect(provider.getSession(request())).resolves.toBeNull();
    expect(logged).not.toHaveBeenCalled();

    // Control: the library's own 500 is a fault, and is logged.
    sessionError = new APIError("INTERNAL_SERVER_ERROR", {
      message: "Failed to get session",
    });
    await expect(provider.getSession(request())).resolves.toBeNull();
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("an unconfigured deployment authenticates NOBODY", async () => {
    // The retired local mode answered this case by signing every visitor in as
    // a fixed admin. There is no such fallback any more: a deployment that
    // cannot build an identity layer serves anonymous requests, full stop.
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    buildError = new Error("better-auth requires a secret");
    const provider = await loadProvider();

    await expect(provider.getSession(request())).resolves.toBeNull();
  });
});
