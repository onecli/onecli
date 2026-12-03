import { describe, expect } from "vitest";

import { decideApproval, waitForApproval } from "../src/control.js";
import { startHeldRequest } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";
import {
  SESSION_ENV,
  addSignedInPerson,
  addWorkspaceKey,
  asSession,
} from "../src/session.js";

// ── A session and the vault it names, on the public build ──────────────────
//
// The public build has flat teams: no role check is installed, so every
// active member of an organization may use every vault of it, with a key or
// with a session. This pins that answer, so the per-vault check the private
// build adds to the session path (private/session-vault-access.test.ts)
// cannot leak into the build that has no way to grant a vault.

const PUBLIC_SESSIONS = {
  expectedEdition: "Onprem" as const,
  env: SESSION_ENV,
};

const PENDING = "/v1/approvals/pending?wait=0";

describe("a session and the vault it names (public build)", () => {
  scenario(
    "any member of the organization may use any of its vaults",
    async (cx) => {
      const upstream = await cx.upstream();
      upstream.respond({ status: 200, body: JSON.stringify({ sent: true }) });
      await cx.seed({
        withApiKey: true,
        rules: [
          {
            name: "needs-approval",
            action: "allow",
            requireApproval: true,
            targets: [{ hostPattern: "127.0.0.1" }],
          },
        ],
      });
      const gw = await cx.startGateway(PUBLIC_SESSIONS);
      // A plain member with no binding of any kind.
      const person = await addSignedInPerson(cx, "p", { member: true });
      const key = await addWorkspaceKey(cx, person, "p", cx.ids.workspace);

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

      // Key and session agree: both are let in.
      const withKey = await fetch(`${gw.origin}${PENDING}`, {
        headers: { authorization: `Bearer ${key}` },
      });
      expect(withKey.status).toBe(200);
      expect(await withKey.text()).toContain(approval.id);

      // Named, or not named (then it is the organization's oldest vault).
      for (const vault of [cx.ids.workspace, undefined]) {
        const pending = await asSession(gw.origin, person, PENDING, { vault });
        expect(pending.status).toBe(200);
        expect(pending.text).toContain(approval.id);
      }

      const approved = await asSession(
        gw.origin,
        person,
        `/v1/approvals/${approval.id}/decision`,
        {
          vault: cx.ids.workspace,
          method: "POST",
          body: { decision: "approve" },
        },
      );
      expect(approved.status).toBe(200);
      expect((await held.response).status).toBe(200);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a signed-in person outside the organization is still refused",
    async (cx) => {
      await cx.seed({ withApiKey: true });
      const gw = await cx.startGateway(PUBLIC_SESSIONS);
      const person = await addSignedInPerson(cx, "p");

      const named = await asSession(gw.origin, person, PENDING, {
        vault: cx.ids.workspace,
      });
      expect([named.status, named.text]).toEqual([401, "workspace not found"]);
      const bare = await asSession(gw.origin, person, PENDING);
      expect([bare.status, bare.text]).toEqual([401, "no workspace found"]);
      // The owner's key still works: the gateway is up, the refusal is the
      // person's.
      await expect(
        decideApproval(gw, cx.ids.apiKey, "no-such-approval", "deny"),
      ).resolves.toMatchObject({ status: 404 });
    },
  );
});
