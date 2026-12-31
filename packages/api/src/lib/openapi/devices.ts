import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ApiEnv } from "../../types";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "../../services/audit-service";
import {
  deviceReachOf,
  getOwnDevice,
  KEY_LEFT_DEVICE,
  listOwnDevices,
  renameOwnDeviceInTx,
  signOutDevices,
} from "../../services/device-service";
import type {
  DeviceOwner,
  DeviceView,
  SignOutActor,
} from "../../services/device-service";
import { MAX_IDENTITY_NAME_LENGTH } from "../../services/identity-service";
import { resolveUserEmail } from "../../middleware/auth/resolve";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { errorJson, idParams } from "./errors";
import { deviceOf } from "./caller";
import { v2Route } from "./route";

/**
 * `/v2/me/devices`: the caller's own devices, the terminals `onecli login`
 * signed in and the machines whose agent sign-up they claimed. Only their
 * person reads and signs them out: no route shows another person's
 * devices. A session that names no organization reaches the devices of
 * every organization its person is an active member of. A key, or a
 * session that names one, reaches that organization's.
 *
 * `DELETE /v2/me/device` is the device signing itself out with its own key
 * (`onecli logout`).
 */

/** A person's call: it may name no organization, and then reaches all. */
const PERSON_AUTH = {
  requireWorkspace: false,
  requireOrganization: false,
} as const;

export const deviceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    organization: z.object({ id: z.string(), name: z.string() }),
    agentKind: z.string().nullable().openapi({
      description:
        "Which agent ran onecli login or onecli signup (claude, codex, ...), as the CLI said. A label only. null when signed out, or unknown.",
    }),
    status: z.enum(["signed_in", "signed_out", "paused"]).openapi({
      description:
        "signed_in: it holds a live device key. signed_out: its key ran out or was replaced; the agent sessions it started run until they end or the device is signed out, and onecli login on it signs it in again. paused: paused before devices could no longer be paused; sign it out.",
    }),
    manages: z.boolean().nullable().openapi({
      description:
        "true: its key may manage, as its person. false: it only starts agent sessions (onecli login --use-only). null when signed out.",
    }),
    signedInAt: z.string().nullable().openapi({
      description: "ISO 8601. When its key was made. null when signed out.",
    }),
    expiresAt: z.string().nullable().openapi({
      description: "ISO 8601. When its key ends. null when signed out.",
    }),
    lastUsedAt: z.string().nullable().openapi({
      description: "ISO 8601, to the minute. null: never used.",
    }),
    liveSessionCount: z.number().int().openapi({
      description: "The agent sessions it started that are not over.",
    }),
    current: z.boolean().openapi({
      description: "true: this call is made with this device's key.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
  })
  .openapi("Device");

export const renameDeviceBodySchema = z
  .object({ name: z.string().trim().min(1).max(MAX_IDENTITY_NAME_LENGTH) })
  .strict()
  .openapi("RenameDevice");

const NO_DEVICE = "No such device of yours.";
const deviceParams = idParams("The device's id.");

/** Field by field: nothing a view gains later goes out unseen. */
const toWire = (device: DeviceView): z.infer<typeof deviceSchema> => ({
  id: device.id,
  name: device.name,
  organization: device.organization,
  agentKind: device.agentKind,
  status: device.status,
  manages: device.manages,
  signedInAt: device.signedInAt?.toISOString() ?? null,
  expiresAt: device.expiresAt?.toISOString() ?? null,
  lastUsedAt: device.lastUsedAt?.toISOString() ?? null,
  liveSessionCount: device.liveSessionCount,
  current: device.current,
  createdAt: device.createdAt.toISOString(),
});

export const listMyDevicesRoute = v2Route({
  method: "get",
  path: "/me/devices",
  auth: "user",
  authOptions: PERSON_AUTH,
  summary: "List your devices",
  description:
    "Your devices, newest first: the terminals onecli login signed in and the machines whose agent sign-up you claimed, signed in or not. A signed-in session that names no organization lists them in every organization you are an active member of; a key, or a session that names one, in that organization.",
  request: { query: pageQuerySchema },
  responses: {
    200: {
      description: "One page of your devices.",
      content: { "application/json": { schema: pageSchema(deviceSchema) } },
    },
  },
});

export const renameMyDeviceRoute = v2Route({
  method: "patch",
  path: "/me/devices/{id}",
  auth: "user",
  authOptions: PERSON_AUTH,
  summary: "Rename your device",
  description:
    "Renames one of your devices. Its name is how you tell it apart in Account > Devices and in onecli devices list.",
  request: {
    params: deviceParams,
    body: {
      required: true,
      content: { "application/json": { schema: renameDeviceBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The device, renamed.",
      content: { "application/json": { schema: deviceSchema } },
    },
    404: errorJson(NO_DEVICE),
    409: errorJson(
      "You already have a device with this name in its organization. The first detail's issue is name_taken.",
    ),
  },
});

export const signOutMyDeviceRoute = v2Route({
  method: "delete",
  path: "/me/devices/{id}",
  auth: "user",
  authOptions: PERSON_AUTH,
  summary: "Sign out your device",
  description:
    "Signs one of your devices out for good: its key stops at once, the agent sessions it started end, and it is removed. onecli login on it later makes a new device.",
  request: { params: deviceParams },
  responses: {
    204: { description: "Signed out." },
    404: errorJson(NO_DEVICE),
  },
});

export const signOutMyDevicesRoute = v2Route({
  method: "delete",
  path: "/me/devices",
  auth: "user",
  authOptions: PERSON_AUTH,
  summary: "Sign out all your devices",
  description:
    "Signs out every one of your devices, as DELETE /v2/me/devices/{id} does one: in every organization you are an active member of for a session that names none, else in the organization of the call. Answers 204 when you have none.",
  responses: {
    204: { description: "Signed out." },
  },
});

export const signOutThisDeviceRoute = v2Route({
  method: "delete",
  path: "/me/device",
  auth: "device",
  summary: "Sign out the device you call from",
  description:
    "The device whose key makes this call signs itself out (onecli logout): its key stops at once, the agent sessions it started end, and it is removed. Works for a key that only starts agent sessions. A machine's auth key is refused.",
  responses: {
    204: { description: "Signed out." },
    409: errorJson(
      `Not signed out: a person claimed this device's sign-up during the call. ${KEY_LEFT_DEVICE}`,
    ),
  },
});

/**
 * The person behind a call to these routes, and what it reaches. `named`:
 * the organization the call is scoped to, null for a session that named
 * none (the person alone, every organization).
 */
const callerOf = async (
  c: Context<ApiEnv>,
): Promise<{
  named: string | null;
  owner: DeviceOwner;
  actor: SignOutActor;
}> => {
  const person = c.get("unscopedPerson");
  const auth = person ? null : c.get("auth");
  const { userId, userEmail } = person ?? c.get("auth");
  const named = auth?.organizationId ?? null;
  return {
    named,
    owner: {
      userId,
      organizationIds: await deviceReachOf(userId, named),
      currentDeviceId: auth?.device?.identityId ?? null,
    },
    actor: { userId, userEmail, via: "person" },
  };
};

/** Mounts the caller's device routes on the `/v2` app. */
export const registerDeviceRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listMyDevicesRoute, async (c) => {
    const query = c.req.valid("query");
    const { named, owner } = await callerOf(c);
    const scope = {
      list: "my-devices",
      organizationId: named ?? "",
      filters: { userId: owner.userId },
    };
    const rows = await listOwnDevices(owner, pageArgs(query, scope));
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(renameMyDeviceRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { name } = c.req.valid("json");
    const { owner, actor } = await callerOf(c);
    await withAuditTx(
      (tx) => renameOwnDeviceInTx(tx, owner, id, name),
      (renamed) =>
        renamed.name === renamed.previousName
          ? null
          : {
              organizationId: renamed.organizationId,
              userId: actor.userId,
              userEmail: actor.userEmail,
              action: AUDIT_ACTIONS.UPDATE,
              resource: AUDIT_RESOURCES.DEVICE,
              source: AUDIT_SOURCE.API,
              metadata: {
                deviceId: renamed.id,
                name: renamed.name,
                previousName: renamed.previousName,
              },
            },
    );
    return c.json(toWire(await getOwnDevice(owner, id)), 200);
  });

  app.openapi(signOutMyDeviceRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { owner, actor } = await callerOf(c);
    await signOutDevices(owner, { id }, actor);
    return c.body(null, 204);
  });

  app.openapi(signOutMyDevicesRoute, async (c) => {
    const { owner, actor } = await callerOf(c);
    await signOutDevices(owner, "all", actor);
    return c.body(null, 204);
  });

  app.openapi(signOutThisDeviceRoute, async (c) => {
    const device = deviceOf(c);
    await signOutDevices(
      {
        userId: device.userId,
        organizationIds: [device.organizationId],
        currentDeviceId: device.identityId,
      },
      { id: device.identityId },
      {
        userId: device.userId,
        userEmail: await resolveUserEmail(device.userId),
        via: "device",
      },
    );
    return c.body(null, 204);
  });
};
