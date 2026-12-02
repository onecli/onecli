import { describe, expect, vi } from "vitest";

import { recordFetch } from "../src/api.js";
import { waitForApproval } from "../src/control.js";
import type { GatewayHandle } from "../src/gateway.js";
import { startHeldRequest } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { SESSION_ENV, addSignedInPerson } from "../src/session.js";

/**
 * The gateway's door for the api, for held approvals
 * (`GET /internal/approvals/pending`, `POST /internal/approvals/{id}/decision`),
 * through the real binary.
 *
 * - The api proves itself with the shared secret and names a workspace and a
 *   person. No key of that person travels.
 * - The gateway asks for itself, on every call, whether that person may act
 *   on that workspace now. The secret alone decides nothing.
 * - A decision is delivered and recorded in the person's name, as one made
 *   with their own key is.
 *
 * Hermetic: the upstream is a local stub.
 */

// Built here, 40 characters (the gateway's floor is 32), so no key-shaped
// literal sits in the file.
const INTERNAL_SECRET = "e2e-door".repeat(5);
const SECRET_HEADER = { "x-gateway-secret": INTERNAL_SECRET };
const WITH_DOOR = {
  env: { GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET, ...SESSION_ENV },
};

/** The owner's key (to watch the held call) and a rule that holds it. */
const HELD_WORLD = {
  withApiKey: true,
  rules: [
    {
      name: "needs-approval",
      action: "allow" as const,
      requireApproval: true,
      targets: [{ hostPattern: "127.0.0.1" }],
    },
  ],
};

interface Answer {
  readonly status: number;
  readonly text: string;
}

const answerOf = async (res: Response): Promise<Answer> => ({
  status: res.status,
  text: await res.text(),
});

/** The list, as the api asks for it. */
const pending = async (
  origin: string,
  names: Record<string, string>,
  headers: Record<string, string> = SECRET_HEADER,
): Promise<Answer> =>
  answerOf(
    await fetch(
      `${origin}/internal/approvals/pending?${new URLSearchParams(names).toString()}`,
      { headers },
    ),
  );

/** A decision, as the api sends it. */
const decide = async (
  origin: string,
  approvalId: string,
  body: unknown,
  headers: Record<string, string> = SECRET_HEADER,
): Promise<Answer> =>
  answerOf(
    await fetch(`${origin}/internal/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

const idsOf = (answer: Answer): string[] => {
  const parsed: unknown = JSON.parse(answer.text);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("requests" in parsed) ||
    !Array.isArray(parsed.requests)
  ) {
    throw new Error(`not a list of held approvals: ${answer.text}`);
  }
  return parsed.requests.map((row: unknown) =>
    typeof row === "object" && row !== null && "id" in row
      ? String(row.id)
      : "",
  );
};

/** The owner's agent makes a call that is held. */
const holdOneCall = async (cx: Cx, gw: GatewayHandle) => {
  const upstream = await cx.upstream();
  upstream.respond({ status: 200, body: JSON.stringify({ sent: true }) });
  const held = await startHeldRequest(
    gw.origin,
    {
      method: "POST",
      url: upstream.url("/v1/send"),
      token: cx.ids.agentToken,
      body: "{}",
    },
    300,
  );
  const approval = await waitForApproval(gw, cx.ids.apiKey);
  return { upstream, held, approval };
};

/** The held call is still held: listed, and nothing reached the upstream. */
const expectStillHeld = async (
  cx: Cx,
  gw: GatewayHandle,
  approvalId: string,
  upstream: { requests(): readonly unknown[] },
) => {
  const list = await pending(gw.origin, {
    workspaceId: cx.ids.workspace,
    userId: cx.ids.user,
  });
  expect(list.status).toBe(200);
  expect(idsOf(list)).toEqual([approvalId]);
  expect(upstream.requests()).toHaveLength(0);
};

/** The request log row of a decided approval. The writer is asynchronous. */
const decidedLog = (cx: Cx, approvalId: string, decision: string) =>
  vi.waitFor(
    async () => {
      const rows = await cx.db.prisma.requestLog.findMany({
        where: { extraData: { path: ["approval_id"], equals: approvalId } },
      });
      for (const row of rows) {
        const extra = row.extraData;
        if (
          extra !== null &&
          typeof extra === "object" &&
          !Array.isArray(extra) &&
          extra.decision === decision
        ) {
          return extra;
        }
      }
      throw new Error(`no ${decision} request log for ${approvalId}`);
    },
    { timeout: 10_000, interval: 100 },
  );

const REFUSED = {
  error: {
    code: "FORBIDDEN",
    message: "This person may not act on this workspace.",
    details: [],
  },
};

/**
 * The api's own client for held approvals, loaded as an api process with
 * this environment would load it. Its settings are read at module load,
 * so they are set first and the modules loaded afresh.
 */
const withApiClient = async <T>(
  env: Record<string, string>,
  run: (
    client: typeof import("@onecli/api/services/gateway-approvals"),
  ) => Promise<T>,
): Promise<T> => {
  const saved = { ...process.env };
  delete process.env.GATEWAY_INTERNAL_SECRET;
  Object.assign(process.env, env);
  vi.resetModules();
  try {
    return await run(await import("@onecli/api/services/gateway-approvals"));
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    vi.resetModules();
  }
};

describe("the gateway's door for the api: held approvals", () => {
  scenario(
    "the api's own client lists and decides by the door, with no key of the person",
    async (cx) => {
      await cx.seed(HELD_WORLD);
      const gw = await cx.startGateway(WITH_DOOR);
      const { upstream, held, approval } = await holdOneCall(cx, gw);
      const member = await addSignedInPerson(cx, "m", { member: true });
      const stranger = await addSignedInPerson(cx, "x");
      const as = (userId: string) => ({
        workspaceId: cx.ids.workspace,
        userId,
      });

      await withApiClient(
        {
          GATEWAY_INTERNAL_URL: gw.origin,
          GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET,
        },
        async (client) => {
          // A person with no key at all reads what waits.
          const rows = await client.listPendingApprovalsAtGateway(
            as(member.id),
          );
          expect(rows.map((row) => row.id)).toEqual([approval.id]);

          // A person of no organization is refused, and decides nothing.
          await expect(
            client.listPendingApprovalsAtGateway(as(stranger.id)),
          ).rejects.toThrow("HTTP 403");
          expect(
            await client.decideApprovalAtGateway({
              ...as(stranger.id),
              approvalId: approval.id,
              decision: "approve",
            }),
          ).toEqual({ outcome: "unauthorized" });
          await expectStillHeld(cx, gw, approval.id, upstream);

          expect(
            await client.decideApprovalAtGateway({
              ...as(member.id),
              approvalId: approval.id,
              decision: "approve",
            }),
          ).toEqual({ outcome: "decided" });
          expect((await held.response).status).toBe(200);
          expect(await upstream.waitForRequests(1)).toHaveLength(1);
          const log = await decidedLog(cx, approval.id, "approval_approved");
          expect(log.approved_by).toBe(member.id);

          // Decided once.
          expect(
            await client.decideApprovalAtGateway({
              ...as(member.id),
              approvalId: approval.id,
              decision: "deny",
            }),
          ).toEqual({ outcome: "not_found" });
        },
      );
    },
  );

  scenario(
    "an api that holds another secret is refused, and falls back on no key",
    async (cx) => {
      await cx.seed(HELD_WORLD);
      const gw = await cx.startGateway(WITH_DOOR);
      const { upstream, approval } = await holdOneCall(cx, gw);
      const actor = {
        workspaceId: cx.ids.workspace,
        userId: cx.ids.user,
      };
      await withApiClient(
        {
          GATEWAY_INTERNAL_URL: gw.origin,
          GATEWAY_INTERNAL_SECRET: "not-yours".repeat(5),
        },
        async (client) => {
          await expect(
            client.listPendingApprovalsAtGateway(actor),
          ).rejects.toThrow("HTTP 401");
          await expect(
            client.decideApprovalAtGateway({
              ...actor,
              approvalId: approval.id,
              decision: "approve",
            }),
          ).rejects.toThrow("HTTP 401");
        },
      );
      await expectStillHeld(cx, gw, approval.id, upstream);
    },
  );

  scenario("an api with no secret is refused as unavailable", async (cx) => {
    await cx.seed(HELD_WORLD);
    const gw = await cx.startGateway(WITH_DOOR);
    const { upstream, held, approval } = await holdOneCall(cx, gw);
    const actor = {
      workspaceId: cx.ids.workspace,
      userId: cx.ids.user,
    };
    // The api knows the gateway's address and holds no secret: there is
    // no door, and no key of the person to go by instead. Each call is
    // refused before anything is sent.
    await withApiClient({ GATEWAY_INTERNAL_URL: gw.origin }, async (client) => {
      const unavailable = {
        code: "UNAVAILABLE",
        message: client.NO_GATEWAY_DOOR_MESSAGE,
      };
      const sent = recordFetch();
      try {
        await expect(
          client.listPendingApprovalsAtGateway(actor),
        ).rejects.toMatchObject(unavailable);
        await expect(
          client.decideApprovalAtGateway({
            ...actor,
            approvalId: approval.id,
            decision: "approve",
          }),
        ).rejects.toMatchObject(unavailable);
      } finally {
        sent.stop();
      }
      // No request left the api, to the gateway or anywhere else.
      expect(sent.calls).toEqual([]);
    });
    await expectStillHeld(cx, gw, approval.id, upstream);

    // Positive control: the same call, the same gateway, an api that
    // holds the secret. The held call is listed and decided by the door.
    await withApiClient(
      {
        GATEWAY_INTERNAL_URL: gw.origin,
        GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET,
      },
      async (client) => {
        const rows = await client.listPendingApprovalsAtGateway(actor);
        expect(rows.map((row) => row.id)).toEqual([approval.id]);
        expect(
          await client.decideApprovalAtGateway({
            ...actor,
            approvalId: approval.id,
            decision: "approve",
          }),
        ).toEqual({ outcome: "decided" });
      },
    );
    expect((await held.response).status).toBe(200);
    expect(await upstream.waitForRequests(1)).toHaveLength(1);
  });

  scenario(
    "lists and approves in the name of the person the api names",
    async (cx) => {
      await cx.seed(HELD_WORLD);
      const gw = await cx.startGateway(WITH_DOOR);
      const { upstream, held, approval } = await holdOneCall(cx, gw);
      const names = { workspaceId: cx.ids.workspace, userId: cx.ids.user };

      // The same rows the person's own key reads.
      const keyed = await answerOf(
        await fetch(`${gw.origin}/v1/approvals/pending?wait=0`, {
          headers: { authorization: `Bearer ${cx.ids.apiKey}` },
        }),
      );
      const list = await pending(gw.origin, names);
      expect(list.status).toBe(200);
      expect(JSON.parse(list.text)).toEqual(JSON.parse(keyed.text));
      expect(idsOf(list)).toEqual([approval.id]);

      const decided = await decide(gw.origin, approval.id, {
        ...names,
        decision: "approve",
      });
      expect(decided.status).toBe(200);
      expect(JSON.parse(decided.text)).toEqual({ success: true });
      expect((await held.response).status).toBe(200);
      expect(await upstream.waitForRequests(1)).toHaveLength(1);

      // Recorded in the person's name, not the api's.
      const log = await decidedLog(cx, approval.id, "approval_approved");
      expect(log.approved_by).toBe(cx.ids.user);

      // Decided once: a second decision finds nothing, as on the keyed route.
      const again = await decide(gw.origin, approval.id, {
        ...names,
        decision: "deny",
      });
      expect(again.status).toBe(404);
      expect(JSON.parse(again.text)).toEqual({ error: "approval_not_found" });

      // No key and no secret in the gateway's log.
      const logs = gw.logs();
      expect(logs).toContain('"auth_method":"internal"');
      expect(logs).not.toContain(INTERNAL_SECRET);
      expect(logs).not.toContain(cx.ids.apiKey);
    },
  );

  scenario("denies in the name of the person the api names", async (cx) => {
    await cx.seed(HELD_WORLD);
    const gw = await cx.startGateway(WITH_DOOR);
    const { upstream, held, approval } = await holdOneCall(cx, gw);

    const decided = await decide(gw.origin, approval.id, {
      workspaceId: cx.ids.workspace,
      userId: cx.ids.user,
      decision: "deny",
    });
    expect(decided.status).toBe(200);
    const denied = await held.response;
    expect(denied.status).toBe(403);
    expect(denied.json()).toMatchObject({ error: "manual_approval_denied" });
    expect(upstream.requests()).toHaveLength(0);
    const log = await decidedLog(cx, approval.id, "approval_denied");
    expect(log.approved_by).toBe(cx.ids.user);
  });

  scenario("only the shared secret opens them", async (cx) => {
    await cx.seed(HELD_WORLD);
    const gw = await cx.startGateway(WITH_DOOR);
    const person = await addSignedInPerson(cx, "s", { member: true });
    const { upstream, held, approval } = await holdOneCall(cx, gw);
    const names = { workspaceId: cx.ids.workspace, userId: cx.ids.user };

    const refused: Record<string, Record<string, string>> = {
      "no credential": {},
      "a wrong secret": { "x-gateway-secret": `${INTERNAL_SECRET}x` },
      "a prefix of the secret": {
        "x-gateway-secret": INTERNAL_SECRET.slice(0, -1),
      },
      "an empty secret": { "x-gateway-secret": "" },
      "the secret as a bearer": { authorization: `Bearer ${INTERNAL_SECRET}` },
      // The owner's own key decides on the keyed route. It is not the api.
      "the person's own key": { authorization: `Bearer ${cx.ids.apiKey}` },
      "an agent token": { authorization: `Bearer ${cx.ids.agentToken}` },
      "a session": {
        cookie: person.cookie,
        "x-workspace-id": cx.ids.workspace,
      },
    };
    for (const [who, headers] of Object.entries(refused)) {
      const list = await pending(gw.origin, names, headers);
      expect(list.status, who).toBe(401);
      expect(list.text, who).not.toContain(approval.id);
      const decided = await decide(
        gw.origin,
        approval.id,
        { ...names, decision: "approve" },
        headers,
      );
      expect(decided.status, who).toBe(401);
    }
    await expectStillHeld(cx, gw, approval.id, upstream);

    // A gateway with no secret has no door, whatever is sent.
    const shut = await cx.startGateway({ env: {} });
    for (const headers of [{}, { "x-gateway-secret": "" }, SECRET_HEADER]) {
      expect((await pending(shut.origin, names, headers)).status).toBe(401);
      expect(
        (
          await decide(
            shut.origin,
            approval.id,
            { ...names, decision: "approve" },
            headers,
          )
        ).status,
      ).toBe(401);
    }

    const logs = gw.logs();
    expect(logs).toContain("internal auth: refused");
    expect(logs).not.toContain(INTERNAL_SECRET);

    // The secret opens it, and the held call goes through.
    const decided = await decide(gw.origin, approval.id, {
      ...names,
      decision: "approve",
    });
    expect(decided.status).toBe(200);
    expect((await held.response).status).toBe(200);
  });

  scenario(
    "refuses a person who may not act on the workspace now",
    async (cx) => {
      await cx.seed(HELD_WORLD);
      const gw = await cx.startGateway(WITH_DOOR);
      const { prisma } = cx.db;
      const { upstream, held, approval } = await holdOneCall(cx, gw);

      // A second member, accepted while they are one.
      const member = await addSignedInPerson(cx, "m", { member: true });
      const stranger = await addSignedInPerson(cx, "x");
      const asMember = { workspaceId: cx.ids.workspace, userId: member.id };
      const accepted = await pending(gw.origin, asMember);
      expect(accepted.status).toBe(200);
      expect(idsOf(accepted)).toEqual([approval.id]);

      // Another organization, its workspace, and a member of it.
      const otherOrg = `${cx.ids.org}-other`;
      const otherWorkspace = `${cx.ids.workspace}-other`;
      await prisma.organization.create({
        data: { id: otherOrg, name: otherOrg, slug: otherOrg },
      });
      await prisma.workspace.create({
        data: {
          id: otherWorkspace,
          name: otherWorkspace,
          organizationId: otherOrg,
        },
      });
      const outsider = await addSignedInPerson(cx, "o");
      await prisma.organizationMember.create({
        data: {
          organizationId: otherOrg,
          userId: outsider.id,
          userEmail: outsider.email,
          role: "owner",
        },
      });

      const expectRefused = async (
        who: string,
        names: { workspaceId: string; userId: string },
      ) => {
        const list = await pending(gw.origin, names);
        expect(list.status, who).toBe(403);
        expect(JSON.parse(list.text), who).toEqual(REFUSED);
        expect(list.text, who).not.toContain(approval.id);
        for (const decision of ["approve", "deny"]) {
          const decided = await decide(gw.origin, approval.id, {
            ...names,
            decision,
          });
          expect(decided.status, `${who} ${decision}`).toBe(403);
          expect(JSON.parse(decided.text), `${who} ${decision}`).toEqual(
            REFUSED,
          );
        }
      };

      // Suspended, then removed: the same person the door accepted above.
      await prisma.organizationMember.updateMany({
        where: { organizationId: cx.ids.org, userId: member.id },
        data: { status: "suspended" },
      });
      await expectRefused("a suspended member", asMember);
      await prisma.organizationMember.deleteMany({
        where: { organizationId: cx.ids.org, userId: member.id },
      });
      await expectRefused("a removed member", asMember);

      await expectRefused("a person who was never a member", {
        workspaceId: cx.ids.workspace,
        userId: stranger.id,
      });
      await expectRefused("a person who does not exist", {
        workspaceId: cx.ids.workspace,
        userId: `${cx.ids.user}-nobody`,
      });
      // The owner here is no member there, and the member there is none here.
      await expectRefused("another organization's workspace", {
        workspaceId: otherWorkspace,
        userId: cx.ids.user,
      });
      await expectRefused("another organization's member", {
        workspaceId: cx.ids.workspace,
        userId: outsider.id,
      });
      await expectRefused("a workspace that does not exist", {
        workspaceId: `${cx.ids.workspace}-none`,
        userId: cx.ids.user,
      });

      // A member of the other organization may read their own workspace, and
      // cannot decide this one's approval by naming theirs: not found, the
      // answer an id that never existed gets.
      const theirs = { workspaceId: otherWorkspace, userId: outsider.id };
      const ownList = await pending(gw.origin, theirs);
      expect(ownList.status).toBe(200);
      expect(idsOf(ownList)).toEqual([]);
      const crossed = await decide(gw.origin, approval.id, {
        ...theirs,
        decision: "approve",
      });
      expect(crossed.status).toBe(404);
      expect(JSON.parse(crossed.text)).toEqual({ error: "approval_not_found" });
      const unknown = await decide(gw.origin, `${approval.id}-none`, {
        ...theirs,
        decision: "approve",
      });
      expect(unknown.status).toBe(404);
      expect(unknown.text).toBe(crossed.text);

      // A second workspace of this organization, which the owner may use.
      // The held call is not listed under it and cannot be decided through
      // it: an approval belongs to one workspace, not to the organization.
      const sibling = `${cx.ids.workspace}-sibling`;
      await prisma.workspace.create({
        data: { id: sibling, name: sibling, organizationId: cx.ids.org },
      });
      const beside = { workspaceId: sibling, userId: cx.ids.user };
      const siblingList = await pending(gw.origin, beside);
      expect(siblingList.status).toBe(200);
      expect(idsOf(siblingList)).toEqual([]);
      const sideways = await decide(gw.origin, approval.id, {
        ...beside,
        decision: "approve",
      });
      expect(sideways.status).toBe(404);
      expect(sideways.text).toBe(crossed.text);

      // Nothing above let the call through.
      await expectStillHeld(cx, gw, approval.id, upstream);
      const done = await decide(gw.origin, approval.id, {
        workspaceId: cx.ids.workspace,
        userId: cx.ids.user,
        decision: "deny",
      });
      expect(done.status).toBe(200);
      expect((await held.response).status).toBe(403);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario("refuses a call it cannot read", async (cx) => {
    await cx.seed(HELD_WORLD);
    const gw = await cx.startGateway(WITH_DOOR);
    const { upstream, held, approval } = await holdOneCall(cx, gw);
    const names = { workspaceId: cx.ids.workspace, userId: cx.ids.user };
    const long = "w".repeat(201);

    const badBodies: Record<string, unknown> = {
      "not json": "{",
      "nothing named": {},
      "no person": { workspaceId: cx.ids.workspace, decision: "approve" },
      "no workspace": { userId: cx.ids.user, decision: "approve" },
      "no decision": names,
      "a decision that is neither": { ...names, decision: "allow" },
      "an extra field": { ...names, decision: "approve", force: true },
      "a misnamed field": {
        workspace_id: cx.ids.workspace,
        userId: cx.ids.user,
        decision: "approve",
      },
      "a blank person": { ...names, userId: " ", decision: "approve" },
      "a blank workspace": { ...names, workspaceId: "", decision: "approve" },
      "a person too long": { ...names, userId: long, decision: "approve" },
      "a workspace too long": {
        ...names,
        workspaceId: long,
        decision: "approve",
      },
      "a person that is not a string": {
        ...names,
        userId: 1,
        decision: "approve",
      },
    };
    for (const [what, body] of Object.entries(badBodies)) {
      const res = await decide(gw.origin, approval.id, body);
      // Soft: every bad body is reported, not only the first.
      expect.soft(res.status, what).toBe(400);
      expect.soft(JSON.parse(res.text), what).toMatchObject({
        error: { code: "INVALID_BODY", details: [] },
      });
    }
    const longId = await decide(gw.origin, long, {
      ...names,
      decision: "approve",
    });
    expect(longId.status).toBe(400);

    const badQueries: Record<string, Record<string, string>> = {
      "nothing named": {},
      "no person": { workspaceId: cx.ids.workspace },
      "no workspace": { userId: cx.ids.user },
      "an extra field": { ...names, organizationId: cx.ids.org },
      "a blank person": { ...names, userId: " " },
      "a workspace too long": { ...names, workspaceId: long },
    };
    for (const [what, query] of Object.entries(badQueries)) {
      const res = await pending(gw.origin, query);
      expect.soft(res.status, what).toBe(400);
      expect.soft(JSON.parse(res.text), what).toMatchObject({
        error: { code: "INVALID_BODY", details: [] },
      });
      expect.soft(res.text, what).not.toContain(approval.id);
    }

    // The limit itself is read: the person is simply not one who may act.
    const atLimit = await pending(gw.origin, {
      ...names,
      userId: "u".repeat(200),
    });
    expect(atLimit.status).toBe(403);

    await expectStillHeld(cx, gw, approval.id, upstream);
    expect(
      (await decide(gw.origin, approval.id, { ...names, decision: "deny" }))
        .status,
    ).toBe(200);
    expect((await held.response).status).toBe(403);
  });

  scenario("are not opened to a browser on another origin", async (cx) => {
    await cx.seed(HELD_WORLD);
    const gw = await cx.startGateway(WITH_DOOR);
    const preflight = (path: string, method: string) =>
      fetch(`${gw.origin}${path}`, {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:10254",
          "access-control-request-method": method,
          "access-control-request-headers": "x-gateway-secret,content-type",
        },
      });
    for (const [path, method] of [
      ["/internal/approvals/pending", "GET"],
      ["/internal/approvals/some-id/decision", "POST"],
    ] as const) {
      const res = await preflight(path, method);
      // No permission to send the header: the browser stops there.
      expect(res.headers.get("access-control-allow-origin"), path).toBeNull();
      expect(res.headers.get("access-control-allow-headers"), path).toBeNull();
    }
    // The keyed route, for contrast, does answer a browser's preflight.
    const keyed = await preflight("/v1/approvals/pending", "GET");
    expect(keyed.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:10254",
    );
  });
});
