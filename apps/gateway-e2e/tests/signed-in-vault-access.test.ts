import { describe, expect } from "vitest";

import { decideApproval, waitForApproval } from "../src/control.js";
import { startHeldRequest } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";
import {
  SIGN_IN_ENV,
  addSignedInPerson,
  addVaultKey,
  asSignedIn,
} from "../src/person.js";

// ── A signed-in person and the vault they name, on the public build ────────
//
// The public build has flat teams: no role check is installed, so every
// active member of an organization may use every vault of it, with a key or
// signed in. This pins that answer, so the per-vault check the private
// build adds for a signed-in person (private/signed-in-vault-access.test.ts)
// cannot leak into the build that has no way to grant a vault.

const PUBLIC_SIGN_IN = {
  expectedEdition: "Onprem" as const,
  env: SIGN_IN_ENV,
};

const PENDING = "/v1/approvals/pending?wait=0";

describe("a signed-in person and the vault they name (public build)", () => {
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
      const gw = await cx.startGateway(PUBLIC_SIGN_IN);
      // A plain member with no binding of any kind.
      const person = await addSignedInPerson(cx, "p", { member: true });
      const key = await addVaultKey(cx, person, "p", cx.ids.vault);

      const held = await startHeldRequest(
        gw.origin,
        {
          method: "POST",
          url: upstream.url("/v1/send"),
          token: cx.ids.sessionToken,
          body: "{}",
        },
        300,
      );
      const approval = await waitForApproval(gw, cx.ids.apiKey);

      // The key and the signed-in person agree: both are let in.
      const withKey = await fetch(`${gw.origin}${PENDING}`, {
        headers: { authorization: `Bearer ${key}` },
      });
      expect(withKey.status).toBe(200);
      expect(await withKey.text()).toContain(approval.id);

      // Named, or not named (then it is the organization's oldest vault).
      for (const vault of [cx.ids.vault, undefined]) {
        const pending = await asSignedIn(gw.origin, person, PENDING, { vault });
        expect(pending.status).toBe(200);
        expect(pending.text).toContain(approval.id);
      }

      const approved = await asSignedIn(
        gw.origin,
        person,
        `/v1/approvals/${approval.id}/decision`,
        {
          vault: cx.ids.vault,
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
      const gw = await cx.startGateway(PUBLIC_SIGN_IN);
      const person = await addSignedInPerson(cx, "p");

      const named = await asSignedIn(gw.origin, person, PENDING, {
        vault: cx.ids.vault,
      });
      expect([named.status, named.text]).toEqual([401, "vault not found"]);
      const bare = await asSignedIn(gw.origin, person, PENDING);
      expect([bare.status, bare.text]).toEqual([401, "no vault found"]);
      // The owner's key still works: the gateway is up, the refusal is the
      // person's.
      await expect(
        decideApproval(gw, cx.ids.apiKey, "no-such-approval", "deny"),
      ).resolves.toMatchObject({ status: 404 });
    },
  );
});
