import { z } from "zod";

/** An id an app sends as text or as a number, kept as text. */
export const idSchema = z.union([z.string(), z.number()]).transform(String);

/** Why a lookup gave nothing, for whoever runs the server. The logger is
 *  loaded here only: app definitions are in the browser's bundle too. */
const report = async (app: string, why: Record<string, unknown>) => {
  const { logger } = await import("../../lib/logger");
  logger.warn(
    { app, ...why },
    "sign-in: the app did not say whose token it is",
  );
};

/**
 * Asks an app about the token a sign-in was just given: whose it is, or
 * which workspace or sites it is for. Null when the app does not say. A
 * sign-in never fails on it: the connection is only named less well, and the
 * log says why, with the status or the fields that were wrong. It never says
 * what the app answered, which can name a person.
 */
export const lookUpToken = async <T>(
  app: string,
  url: string,
  schema: z.ZodType<T>,
  init: RequestInit,
): Promise<T | null> => {
  try {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await report(app, { status: res.status });
      return null;
    }
    const answer = schema.safeParse(await res.json());
    if (answer.success) return answer.data;
    await report(app, {
      fields: answer.error.issues.map((issue) => issue.path.join(".")),
    });
  } catch (err) {
    await report(app, { error: err instanceof Error ? err.name : "unknown" });
  }
  return null;
};
