import type { Context } from "hono";
import { authMdUrl } from "../agent-auth-discovery";
import { ERROR_STATUS, errorBody } from "./errors";

/**
 * Ways in that agents had once, by path under `/v2`. Pages that named them
 * live on in searches and caches, so an agent still calls them. A bare 404
 * reads as "not deployed yet", so these answer 410 and name the way in of
 * today. They are in no document of the API: nobody should build on them.
 */
export const REMOVED_V2_PATHS = [
  "/agent-signups",
  "/agent-session-requests",
] as const;

/** 410 for a call that is gone, pointing to `auth.md`. */
export const v2Removed = (c: Context) => {
  const page = authMdUrl();
  const next =
    page === null ? "" : ` Fetch ${page} for how an agent gets a session now.`;
  return c.json(
    errorBody(
      c,
      "gone",
      `This call was removed, and the page that named it is old.${next}`,
      [],
      page,
    ),
    ERROR_STATUS.gone,
  );
};
