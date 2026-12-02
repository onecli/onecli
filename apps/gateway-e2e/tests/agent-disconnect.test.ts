import { describe, expect, vi } from "vitest";

import { PERSON_SESSION, recordFetch, startApiApp } from "../src/api.js";
import { E2E_PEPPER, newToken, storedHash } from "../src/credentials.js";
import type { GatewayHandle } from "../src/gateway.js";
import { connectThroughProxy, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * Disconnecting an agent through the REAL api, seen from the real gateway.
 *
 * - The agent's credential gets through the proxy until the disconnect, and
 *   is refused on the very next request after it. The gateway checks an
 *   agent's credential on every request, so this holds with no flush.
 * - A rename is not a disconnect: the credential keeps working.
 * - Another agent on the same vault keeps working.
 * - The one call the api makes to the gateway goes to the door for the api
 *   and carries nothing of the caller and no agent credential.
 * - A place that connects to another vault with replace: its old
 *   credential is refused on the next request, and the new one is checked
 *   by the gateway against the hash the api stored.
 *
 * Hermetic: the upstream is a local stub.
 */

// Built here, 40 characters (the gateway's floor is 32), so no key-shaped
// literal sits in the file.
const INTERNAL_SECRET = "e2e-door".repeat(5);
const DOOR = "/internal/cache/invalidate";
const HELD_HEADER = "OneCLI-Agent-Credential";
const SECRET = "sk-e2e-disconnect-value";

/**
 * The real api in this process, on the scenario's database, told where the
 * gateway is. Every call it makes with `fetch` is recorded whole.
 */
const realApi = async (cx: Cx, gw: GatewayHandle) => {
  const { app, restore } = await startApiApp(cx, gw, {
    internalSecret: INTERNAL_SECRET,
  });
  const recorder = recordFetch();

  const asPerson = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(`/v2${path}`, {
      method,
      headers: {
        authorization: PERSON_SESSION,
        "x-organization-id": cx.ids.org,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  return {
    asPerson,
    outgoing: recorder.calls,
    close: async () => {
      recorder.stop();
      await restore();
    },
  };
};

/** A live credential for an agent, hashed as the api hashes it. */
const giveCredential = async (cx: Cx, agentId: string) => {
  const made = newToken("oc_agent_");
  // One live credential per agent: this one replaces the seeded one.
  await cx.db.prisma.agentCredential.updateMany({
    where: { agentId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  await cx.db.prisma.agentCredential.create({
    data: {
      organizationId: cx.ids.org,
      agentId,
      tokenId: made.tokenId,
      secretHash: storedHash(made.token, E2E_PEPPER),
      createdVia: "connect",
      createdBy: "e2e",
    },
  });
  return made;
};

describe("disconnecting an agent", () => {
  scenario(
    "its credential is refused by the gateway on the next request",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        grantAll: true,
        // Seeds the person whose session disconnects the agent.
        withApiKey: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const made = await giveCredential(cx, cx.ids.agent);
      // A second agent on the same vault, to show it is left alone.
      const neighbour = await cx.db.prisma.agent.create({
        data: {
          workspaceId: cx.ids.workspace,
          name: "neighbour",
          identifier: `${cx.ids.nonce}-neighbour`,
        },
      });
      await cx.db.prisma.agentProfile.create({
        data: {
          agentId: neighbour.id,
          profileId: cx.ids.profile,
          organizationId: cx.ids.org,
        },
      });
      const neighbourMade = await giveCredential(cx, neighbour.id);

      const gw = await cx.startGateway({
        env: {
          CREDENTIAL_PEPPER_SECRET: E2E_PEPPER,
          GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET,
        },
      });
      const proxied = async (token: string) =>
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token,
          })
        ).status;

      const api = await realApi(cx, gw);
      try {
        // Before: it gets through.
        expect(await proxied(made.token)).toBe(200);
        expect(await proxied(neighbourMade.token)).toBe(200);
        const [seen] = await upstream.waitForRequests(1);
        expect(seen?.header("x-test-key")).toBe(SECRET);

        // A rename is not a disconnect.
        const renamed = await api.asPerson("PATCH", `/agents/${cx.ids.agent}`, {
          name: "renamed",
        });
        expect(renamed.status).toBe(200);
        expect(api.outgoing).toEqual([]);
        expect(await proxied(made.token)).toBe(200);

        const gone = await api.asPerson("DELETE", `/agents/${cx.ids.agent}`);
        expect(gone.status).toBe(204);

        // The very next request, on both ways into the proxy.
        expect(await proxied(made.token)).toBe(407);
        expect(
          (await connectThroughProxy(gw.origin, upstream.authority, made))
            .status,
        ).toBe(407);
        // The other agent on the vault is untouched.
        expect(await proxied(neighbourMade.token)).toBe(200);

        // One call, to the door, by the vault. Nothing of the caller and no
        // agent credential is in it.
        expect(api.outgoing.map((c) => c.url)).toEqual([`${gw.origin}${DOOR}`]);
        expect(JSON.parse(api.outgoing[0]?.body ?? "null")).toEqual({
          workspaceIds: [cx.ids.workspace],
        });
        expect(Object.keys(api.outgoing[0]?.headers ?? {}).sort()).toEqual([
          "content-type",
          "x-gateway-secret",
        ]);
        const sent = JSON.stringify(api.outgoing);
        expect(sent).not.toContain(PERSON_SESSION);
        expect(sent).not.toContain(made.secret);

        // Nothing is left to check a credential against.
        expect(
          await cx.db.prisma.agentCredential.count({
            where: { agentId: cx.ids.agent },
          }),
        ).toBe(0);
      } finally {
        await api.close();
      }
    },
  );

  scenario(
    "a replaced agent's credential is refused, and the new one is accepted",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        grantAll: true,
        // Seeds the person whose session connects the place again.
        withApiKey: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const held = await giveCredential(cx, cx.ids.agent);

      const gw = await cx.startGateway({
        env: {
          CREDENTIAL_PEPPER_SECRET: E2E_PEPPER,
          GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET,
        },
      });
      const proxied = async (token: string) =>
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token,
          })
        ).status;

      const api = await realApi(cx, gw);
      try {
        // A second vault of the same organization, one agents can connect to.
        const { vaultAccessProfileCreate } =
          await import("@onecli/api/services/access-profile-service");
        const second = `${cx.ids.workspace}-second`;
        await cx.db.prisma.workspace.create({
          data: {
            id: second,
            name: "second",
            organizationId: cx.ids.org,
            accessProfile: vaultAccessProfileCreate(cx.ids.org),
          },
        });

        expect(await proxied(held.token)).toBe(200);

        // Without replace the place is refused, and keeps working.
        const refused = await api.asPerson(
          "POST",
          "/agents",
          { vaultId: second },
          { [HELD_HEADER]: held.token },
        );
        expect(refused.status).toBe(409);
        expect(await proxied(held.token)).toBe(200);
        expect(api.outgoing).toEqual([]);

        const replaced = await api.asPerson(
          "POST",
          "/agents",
          { vaultId: second, replace: true },
          { [HELD_HEADER]: held.token },
        );
        expect(replaced.status).toBe(201);
        const body: unknown = await replaced.json();
        if (
          typeof body !== "object" ||
          body === null ||
          !("credential" in body) ||
          typeof body.credential !== "string" ||
          !("id" in body) ||
          typeof body.id !== "string"
        ) {
          throw new Error("no credential in the answer");
        }

        // The old credential, on the very next request, both ways in.
        expect(await proxied(held.token)).toBe(407);
        expect(
          (await connectThroughProxy(gw.origin, upstream.authority, held))
            .status,
        ).toBe(407);

        // One call to the gateway, naming the vault the place left.
        expect(api.outgoing.map((c) => c.url)).toEqual([`${gw.origin}${DOOR}`]);
        expect(JSON.parse(api.outgoing[0]?.body ?? "null")).toEqual({
          workspaceIds: [cx.ids.workspace],
        });
        const sent = JSON.stringify(api.outgoing);
        expect(sent).not.toContain(held.secret);
        expect(sent).not.toContain(body.credential);

        // The new credential is the api's own, hashed by the api: the
        // gateway accepts it, forwards the call and records the use.
        const before = upstream.requests().length;
        expect(await proxied(body.credential)).toBe(200);
        await upstream.waitForRequests(before + 1);
        const newAgentId = body.id;
        await vi.waitFor(
          async () => {
            const row = await cx.db.prisma.agentCredential.findFirstOrThrow({
              where: { agentId: newAgentId },
            });
            expect(row.lastUsedAt).not.toBeNull();
          },
          { timeout: 10_000, interval: 100 },
        );
      } finally {
        await api.close();
      }
    },
  );
});
