import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import type { OrgRole } from "../../providers/types";
import { getMeUser, listUserOrganizations } from "../../services/me-service";
import { updateProfile } from "../../services/user-service";
import { errorJson, errorResponse } from "./errors";
import { mountPersonRoute } from "./person-route";
import { v2Route } from "./route";

/**
 * `/v2/me`: who is calling, the organizations they are an active member
 * of, and the organization this call is scoped to. The caller's own facts
 * only, and never a credential, a session or a provider id.
 */

const ROLES = [
  "owner",
  "admin",
  "member",
] as const satisfies readonly OrgRole[];

export const meOrganizationSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    role: z.enum(ROLES),
    logoUrl: z.string().nullable().openapi({
      description:
        "The organization's logo, an image URL that needs no credential. Null when it has none.",
    }),
  })
  .openapi("MeOrganization");

export const meSchema = z
  .object({
    user: z.object({
      id: z.string(),
      email: z.string(),
      name: z.string().nullable(),
      signsInWithEmail: z.boolean().openapi({
        description:
          "Whether you sign in with an email and a password of your own (self-hosted). False for an account that only ever used another sign-in.",
      }),
    }),
    organizations: z.array(meOrganizationSchema).openapi({
      description: "Your active memberships, oldest first.",
    }),
    activeOrganizationId: z.string().nullable().openapi({
      description:
        "The organization this call is scoped to. Null when the call named none: a signed-in person with no X-Organization-Id or X-Workspace-Id.",
    }),
  })
  .openapi("Me");

export type Me = z.infer<typeof meSchema>;

export const getMeRoute = v2Route({
  method: "get",
  path: "/me",
  auth: "user",
  authOptions: { requireWorkspace: false, requireOrganization: false },
  summary: "Read who you are",
  description:
    "You, the organizations you are an active member of, and the organization this call is scoped to.",
  responses: {
    200: {
      description: "You.",
      content: { "application/json": { schema: meSchema } },
    },
    404: errorJson("Your user is gone."),
  },
});

export const meNameBodySchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(1, "Enter a name.")
      .max(255, "Use at most 255 characters."),
  })
  .openapi("MeName");

export const meUserSchema = z
  .object({
    id: z.string(),
    email: z.string(),
    name: z.string().nullable(),
  })
  .openapi("MeUser");

/**
 * Your own name. A session only (`auth: "person"`): no key renames a
 * person, and the call names no organization, so it works for a person in
 * none. No audit row: the audit log is per organization and a person's name
 * belongs to none (as `PATCH /v1/user`).
 */
export const updateMeRoute = v2Route({
  method: "patch",
  path: "/me",
  auth: "person",
  summary: "Change your name",
  description:
    "Sets the name teammates and agents see for you. A signed-in session only.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: meNameBodySchema } },
    },
  },
  responses: {
    200: {
      description: "You, renamed.",
      content: { "application/json": { schema: meUserSchema } },
    },
  },
});

const isRole = (role: string): role is OrgRole => ROLES.some((r) => r === role);

/** An unknown stored role reads as the least one, never as more. */
const toRole = (role: string): OrgRole => (isRole(role) ? role : "member");

/** Mounts `/me` on the `/v2` app. */
export const registerMeRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(getMeRoute, async (c) => {
    // A session that named no scope: the person alone, no organization.
    const person = c.get("unscopedPerson");
    const userId = person ? person.userId : c.get("auth").userId;
    const activeOrganizationId = person ? null : c.get("auth").organizationId;
    const [user, organizations] = await Promise.all([
      getMeUser(userId),
      listUserOrganizations(userId),
    ]);
    if (!user) return errorResponse(c, "not_found", "Your user is gone.");
    return c.json(
      {
        user,
        organizations: organizations.map((o) => ({
          ...o,
          role: toRole(o.role),
        })),
        activeOrganizationId,
      },
      200,
    );
  });

  mountPersonRoute(app, updateMeRoute, async (c) => {
    const { userId } = c.get("sessionUser");
    const { name } = c.req.valid("json");
    return c.json(await updateProfile(userId, name), 200);
  });
};
