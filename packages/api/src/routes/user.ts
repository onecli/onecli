import { Hono } from "hono";
import type { ApiEnv } from "../types";
import { auth, sessionAuth } from "../middleware/auth";
import { getUser, updateProfile } from "../services/user-service";
import { refuseOldKeyRoute } from "../services/moved-key";
import {
  deleteAccount,
  planAccountDeletion,
} from "../services/account-deletion-service";
import { updateProfileSchema } from "../validations/user";

// Identity routes work without a workspace: an ORG key carries no workspace of
// its own, and `onecli auth login` verifies keys via GET /user — with the
// default requireWorkspace it read every org key as invalid. Per-handler
// rather than `use("*")` so the account-deletion pair below can run under
// the session-only `sessionAuth()` instead.
const identity = auth({ requireWorkspace: false });

// The account itself belongs to the PERSON, not to any tenant: these two
// must answer a user who belongs to no organization at all (an org-scoped
// auth could not even resolve their session), and an API key — which acts
// for a workspace or an org — may never delete the account that owns it.
const person = sessionAuth();

export const userRoutes = () => {
  const app = new Hono<ApiEnv>();

  // GET /user
  app.get("/", identity, async (c) => {
    const auth = c.get("auth");
    const user = await getUser(auth.userId);
    return c.json(user);
  });

  // PATCH /user
  app.patch("/", identity, async (c) => {
    const auth = c.get("auth");
    const body = await c.req.json().catch(() => null);
    const parsed = updateProfileSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid request body" },
        400,
      );
    }

    const user = await updateProfile(auth.userId, parsed.data.name);
    return c.json(user);
  });

  // DELETE /user — the account, tearing down the user's organizations on the
  // way out (sole-member orgs deleted, shared orgs left). Refuses with 409
  // while the user owns an org that has other members. No audit row: every
  // row this user authored goes with the account.
  app.delete("/", person, async (c) => {
    await deleteAccount(c.get("sessionUser"));
    return c.body(null, 204);
  });

  // GET /user/deletion-impact — what DELETE /user would do to each of the
  // user's organizations, for the dialog to acknowledge one by one.
  app.get("/deletion-impact", person, async (c) => {
    const { userId } = c.get("sessionUser");
    return c.json({ organizations: await planAccountDeletion(userId) });
  });

  // GET /user/api-key showed the caller's key for a workspace. A key is
  // stored hashed, so there is no value to show and none is made here: 410
  // with the way forward.
  app.get("/api-key", identity, async (c) => {
    const auth = c.get("auth");
    return refuseOldKeyRoute(auth.userId, auth.workspaceId);
  });

  // POST /user/api-key/regenerate replaced that key. It answers 410 the
  // same way and writes nothing: a key is made and revoked by name under
  // `/v2/keys`.
  app.post("/api-key/regenerate", identity, async (c) => {
    const auth = c.get("auth");
    return refuseOldKeyRoute(auth.userId, auth.workspaceId);
  });

  return app;
};
