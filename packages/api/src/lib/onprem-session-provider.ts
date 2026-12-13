import { isAPIError } from "better-auth/api";
import type { SessionProvider, SessionUser } from "../providers/types";
import { logger } from "./logger";
import { getOnpremAuth } from "./better-auth";
import { readExternalAuthId } from "./better-auth-contract";

/**
 * Logs a session read that threw, and nothing of the request.
 *
 * The library answers a missing, forged or ended cookie with no session. It
 * throws when it cannot read at all: the database is out of reach, or
 * (since better-auth 1.7) the generated Prisma client and the library's
 * tables differ, which it then refuses on every request. The caller still
 * fails closed, but a broken deployment must not look exactly like a
 * signed-out visitor. Only the message's first line is kept (a Prisma
 * message starts with a blank one): its later lines can quote the query, and
 * this query's argument is the session token.
 *
 * One throw is not a fault and is not logged: a 401 from the library, which
 * it gives when the session is deleted while it is being refreshed (a
 * sign-out racing this request). That is simply no session.
 */
export const logSessionReadFailure = (err: unknown): void => {
  if (isAPIError(err) && err.status === "UNAUTHORIZED") return;
  const error = err instanceof Error ? err : new Error(String(err));
  const code =
    "code" in error && typeof error.code === "string" ? error.code : undefined;
  logger.error(
    {
      errName: error.name,
      errCode: code,
      reason: error.message.trim().split("\n", 1)[0],
    },
    "session read failed, treating as anonymous",
  );
};

/**
 * The self-hosted (onprem) browser-session provider — the standalone
 * api-server's counterpart to the web app's session dispatch.
 *
 * Every request is resolved from the session cookie. There is no unauthenticated
 * arm: a self-hosted deployment signs people in or it serves nobody.
 *
 * better-auth verifies the cookie signature and reads the backing `sessions`
 * row, so a revoked or expired session resolves to nothing the moment its row
 * is gone — no token lifetime to wait out.
 *
 * The returned `id` is `externalAuthId`, NOT better-auth's own user id: that
 * is the identity the API middleware and the gateway resolve users by
 * (`middleware/auth/session.ts`, `db::find_user_by_external_auth_id`). It is
 * stamped on every user row at creation, so a session without one means a row
 * predating that guarantee — treated as unauthenticated rather than guessed at.
 */
const cookieSession = async (request: Request): Promise<SessionUser | null> => {
  let auth: ReturnType<typeof getOnpremAuth>;
  try {
    auth = getOnpremAuth();
  } catch (err) {
    // The identity layer could not be built at all — a missing secret, or a
    // deployment that should not be using this provider. Still fail closed,
    // but say so: silently answering "not signed in" makes a configuration
    // problem look exactly like an anonymous visitor.
    logger.error({ err }, "session auth unavailable — treating as anonymous");
    return null;
  }

  let session: Awaited<ReturnType<typeof auth.api.getSession>>;
  try {
    session = await auth.api.getSession({ headers: request.headers });
  } catch (err) {
    logSessionReadFailure(err);
    return null;
  }

  const user = session?.user;
  if (!user?.email) return null;

  const externalAuthId = readExternalAuthId(user);
  if (!externalAuthId) return null;

  return {
    id: externalAuthId,
    email: user.email,
    name: user.name ?? undefined,
    emailVerified: user.emailVerified,
  };
};

export const onpremSessionProvider: SessionProvider = {
  getSession: (request) => cookieSession(request),
};
