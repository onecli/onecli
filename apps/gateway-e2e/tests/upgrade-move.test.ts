import { describe, expect, vi } from "vitest";

import { PERSON_SESSION, startApiApp } from "../src/api.js";
import { decideApproval } from "../src/control.js";
import { E2E_PEPPER } from "../src/credentials.js";
import { addSecret } from "../src/fixtures.js";
import { startHeldRequest, throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

/**
 * The upgrade to 3.0, end to end: a workspace as 2.x left it, the data
 * move, then a new agent through the real api and the real gateway.
 *
 * - Two agents with no profile row hold per-agent grants: both hold key A,
 *   only one holds key B. The move cannot split them (A would be in two
 *   vaults), so the workspace stays one vault with the merge of their
 *   grants: A, which both held, stays allow, and B becomes ask.
 * - An agent connected after the move (`POST /v2/agents`) gets A at once,
 *   and B once a person approves the call.
 * - A token from before 3.0 is refused by the gateway, and the calls that
 *   handed one out answer 410.
 *
 * Hermetic: the upstream is a local stub.
 */

// Built here, 40 characters (the gateway's floor is 32), so no key-shaped
// literal sits in the file.
const INTERNAL_SECRET = "e2e-door".repeat(5);
const HOLD_MS = 300;
const KEY_A = "sk-e2e-upgrade-shared";
const KEY_B = "sk-e2e-upgrade-partial";

describe("the 3.0 upgrade, end to end", () => {
  scenario(
    "a merged vault gives a new agent the shared key, and asks for the rest",
    async (cx) => {
      const upstream = await cx.upstream();
      upstream.respond({ status: 200, body: JSON.stringify({ ok: true }) });
      await cx.seed({ withApiKey: true, withOrgApiKey: true });
      const gw = await cx.startGateway({
        env: {
          CREDENTIAL_PEPPER_SECRET: E2E_PEPPER,
          GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET,
        },
      });
      const { app, restore } = await startApiApp(cx, gw, {
        internalSecret: INTERNAL_SECRET,
      });
      try {
        // A workspace as 2.x left it: no access profile, two agents with
        // no profile row, and a grant per agent per key.
        const old = `${cx.ids.workspace}-old`;
        const [agentAB, agentA] = [`${old}-agent-ab`, `${old}-agent-a`];
        await cx.db.prisma.workspace.create({
          data: { id: old, name: old, organizationId: cx.ids.org },
        });
        for (const id of [agentAB, agentA]) {
          await cx.db.prisma.agent.create({
            data: { id, workspaceId: old, name: id, identifier: id },
          });
        }
        const inOld = { ...cx.ids, workspace: old };
        const [secretA, secretB] = [`${old}-sec-a`, `${old}-sec-b`];
        await addSecret(
          cx.db.prisma,
          inOld,
          { hostPattern: "127.0.0.1", headerName: "x-key-a", value: KEY_A },
          secretA,
        );
        await addSecret(
          cx.db.prisma,
          inOld,
          { hostPattern: "127.0.0.1", headerName: "x-key-b", value: KEY_B },
          secretB,
        );
        const grants =
          await import("@onecli/api/services/vault-move/old-grants.testing");
        const scope = { workspaceId: old, organizationId: cx.ids.org };
        await grants.setSecretGrant(scope, agentAB, secretA, cx.ids.user);
        await grants.setSecretGrant(scope, agentAB, secretB, cx.ids.user);
        await grants.setSecretGrant(scope, agentA, secretA, cx.ids.user);

        // The move, as the operator runs it.
        const { exitCodeOf, runVaultMove, summaryLines } =
          await import("@onecli/api/services/vault-move/run");
        const printed: string[] = [];
        const summary = await runVaultMove({
          apply: true,
          print: (line) => printed.push(line),
          organizationIds: [cx.ids.org],
        });
        const report = [...printed, ...summaryLines(summary)].join("\n");
        expect(exitCodeOf(summary), report).toBe(0);
        expect(report).toContain("merged (agents differ");
        expect(report).toContain("workspaces merged into one vault: 1");
        expect(report).toContain("permissions made ask by a merge: 1");
        // The workspace stayed one vault, and both old agents are on it.
        const link = await cx.db.prisma.accessProfileVault.findFirstOrThrow({
          where: { vaultId: old },
        });
        expect(
          (
            await cx.db.prisma.agentProfile.findMany({
              where: { agentId: { in: [agentAB, agentA] } },
            })
          ).map((row) => row.profileId),
        ).toEqual([link.profileId, link.profileId]);

        // A new agent connects to the vault through the real api.
        const made = await app.request("/v2/agents", {
          method: "POST",
          headers: {
            authorization: PERSON_SESSION,
            "x-organization-id": cx.ids.org,
            "content-type": "application/json",
          },
          body: JSON.stringify({ vaultId: old, name: "after-upgrade" }),
        });
        expect(made.status).toBe(201);
        const { credential } = (await made.json()) as { credential: string };
        expect(credential.startsWith("oc_agent_")).toBe(true);

        // A call that would carry both keys waits for a person: B asks.
        const held = await startHeldRequest(
          gw.origin,
          { url: upstream.url("/v1/models"), token: credential },
          HOLD_MS,
        );
        // The organization's key, in the moved vault.
        const inVault = { "x-workspace-id": old };
        const pending = await vi.waitFor(
          async () => {
            const res = await fetch(
              `${gw.origin}/v1/approvals/pending?wait=0`,
              {
                headers: {
                  authorization: `Bearer ${cx.ids.orgApiKey}`,
                  ...inVault,
                },
              },
            );
            expect(res.status).toBe(200);
            const body = (await res.json()) as {
              requests?: { id: string }[];
            };
            const [first] = body.requests ?? [];
            if (first === undefined) throw new Error("no approval yet");
            return first;
          },
          { timeout: 15_000, interval: 200 },
        );
        const decided = await decideApproval(
          gw,
          cx.ids.orgApiKey,
          pending.id,
          "approve",
          inVault,
        );
        expect(decided.status).toBe(200);
        expect((await held.response).status).toBe(200);
        const [seen] = await upstream.waitForRequests(1);
        expect(seen?.header("x-key-a")).toBe(KEY_A);
        expect(seen?.header("x-key-b")).toBe(KEY_B);

        // A token from before 3.0 gets nowhere.
        const oldToken = await throughProxy(gw.origin, {
          url: upstream.url("/v1/models"),
          token: `aoc_${"0".repeat(64)}`,
        });
        expect(oldToken.status).toBe(407);
        // The calls that handed one out are gone, with the way forward.
        for (const [method, path] of [
          ["GET", "/v1/agents"],
          ["POST", "/v1/agents"],
          ["GET", "/v1/container-config"],
        ] as const) {
          const res = await app.request(path, {
            method,
            headers: { authorization: PERSON_SESSION, "x-workspace-id": old },
          });
          expect({ method, path, status: res.status }).toEqual({
            method,
            path,
            status: 410,
          });
          expect(await res.text()).toContain("removed in OneCLI 3.0");
        }
        expect(upstream.requests()).toHaveLength(1);
      } finally {
        await restore();
      }
    },
  );
});
