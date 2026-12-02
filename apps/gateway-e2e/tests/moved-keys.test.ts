import { describe, expect, vi } from "vitest";

import { decideApproval, waitForApproval } from "../src/control.js";
import { startHeldRequest } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

/**
 * Old keys as they are stored, on the real binary.
 *
 * An old key is a row that holds its hash, and nothing holds the key. The
 * gateway must accept the very key a person still holds, for the same
 * workspace or organization as before, and record what it does in the same
 * person's name. The two keys here are the fixture's own, so this is also
 * the proof that every other scenario's key is one the gateway finds.
 */

/** The owner with both keys, and a rule that holds every call for approval. */
const HELD_WORLD = {
  withApiKey: true,
  withOrgApiKey: true,
  rules: [
    {
      name: "needs-approval",
      action: "allow" as const,
      requireApproval: true,
      targets: [{ hostPattern: "127.0.0.1" }],
    },
  ],
};

const me = (origin: string, key: string, workspace?: string) =>
  fetch(`${origin}/me`, {
    headers: {
      authorization: `Bearer ${key}`,
      ...(workspace ? { "x-workspace-id": workspace } : {}),
    },
  });

describe("old keys, stored as their hash", () => {
  scenario(
    "a hashed old key works, for the same person and place",
    async (cx) => {
      const upstream = await cx.upstream();
      upstream.respond({ status: 200, body: JSON.stringify({ sent: true }) });
      await cx.seed(HELD_WORLD);
      const workspaceKey = cx.ids.apiKey;
      const organizationKey = cx.ids.orgApiKey;
      // The gateway's own pepper is the harness default: no env is passed.
      const gw = await cx.startGateway();

      // The database holds no key, whole or in part: two rows, each with
      // the hash alone, each its person's.
      const stored = await cx.db.prisma.managingKey.findMany({
        where: { organizationId: cx.ids.org },
      });
      expect(stored).toHaveLength(2);
      const text = JSON.stringify(stored);
      for (const key of [workspaceKey, organizationKey]) {
        expect(text).not.toContain(key);
        expect(text).not.toContain(key.slice(-64));
      }
      expect(stored.every((row) => row.createdVia === "migrated")).toBe(true);
      expect(stored.every((row) => row.userId === cx.ids.user)).toBe(true);

      // The gateway accepts both keys.
      const asWorkspace = await me(gw.origin, workspaceKey);
      expect(asWorkspace.status).toBe(200);
      // `/me` answers the person's id: the key is still that person's.
      expect(await asWorkspace.text()).toBe(cx.ids.user);
      const asOrganization = await me(
        gw.origin,
        organizationKey,
        cx.ids.workspace,
      );
      expect(asOrganization.status).toBe(200);
      expect(await asOrganization.text()).toBe(cx.ids.user);

      // A second workspace of the same organization, for the fence below.
      const other = `${cx.ids.workspace}-other`;
      await cx.db.prisma.workspace.create({
        data: { id: other, name: other, organizationId: cx.ids.org },
      });

      // It decides a held call, recorded in its person's name.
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
      const approval = await waitForApproval(gw, workspaceKey);

      // The workspace key reaches the workspace it reached before and no
      // other: naming the second one in the header moves it nowhere (the
      // held call of its own workspace is still what it reads), while the
      // organization key, which follows the header, reads the second one
      // as empty.
      const listed = async (key: string, workspace: string) => {
        const res = await fetch(`${gw.origin}/v1/approvals/pending?wait=0`, {
          headers: {
            authorization: `Bearer ${key}`,
            "x-workspace-id": workspace,
          },
        });
        expect(res.status).toBe(200);
        return res.text();
      };
      expect(await listed(workspaceKey, other)).toContain(approval.id);
      expect(await listed(organizationKey, other)).not.toContain(approval.id);
      expect(await listed(organizationKey, cx.ids.workspace)).toContain(
        approval.id,
      );
      const decided = await decideApproval(
        gw,
        workspaceKey,
        approval.id,
        "approve",
      );
      expect(decided.status).toBe(200);
      expect((await held.response).status).toBe(200);
      await vi.waitFor(
        async () => {
          const rows = await cx.db.prisma.requestLog.findMany({
            where: {
              extraData: { path: ["approval_id"], equals: approval.id },
            },
          });
          const names = rows.map((row) =>
            row.extraData !== null &&
            typeof row.extraData === "object" &&
            !Array.isArray(row.extraData)
              ? row.extraData.approved_by
              : undefined,
          );
          expect(names).toContain(cx.ids.user);
        },
        { timeout: 10_000, interval: 100 },
      );

      // No log line of the gateway holds either key.
      const logs = gw.logs();
      expect(logs).not.toContain(workspaceKey);
      expect(logs).not.toContain(organizationKey);
    },
  );

  scenario(
    "a hashed old key stops with its person, its row, its workspace and its pepper",
    async (cx) => {
      await cx.seed(HELD_WORLD);
      const workspaceKey = cx.ids.apiKey;
      const organizationKey = cx.ids.orgApiKey;
      const gw = await cx.startGateway();
      expect((await me(gw.origin, workspaceKey)).status).toBe(200);
      expect(
        (await me(gw.origin, organizationKey, cx.ids.workspace)).status,
      ).toBe(200);

      // A gateway with no pepper cannot hash, and nothing holds the key
      // itself: there is no other way in.
      const noPepper = await cx.startGateway({
        unsetEnv: ["CREDENTIAL_PEPPER_SECRET"],
      });
      expect((await me(noPepper.origin, workspaceKey)).status).toBe(401);
      expect(
        (await me(noPepper.origin, organizationKey, cx.ids.workspace)).status,
      ).toBe(401);

      // A key that differs in its last character matches no row.
      const last = workspaceKey.slice(-1) === "0" ? "1" : "0";
      const forged = `${workspaceKey.slice(0, -1)}${last}`;
      expect((await me(gw.origin, forged)).status).toBe(401);

      // Suspending the person stops both keys at once, and lifting it
      // brings them back.
      const membership = {
        organizationId: cx.ids.org,
        userId: cx.ids.user,
      };
      await cx.db.prisma.organizationMember.updateMany({
        where: membership,
        data: { status: "suspended" },
      });
      expect((await me(gw.origin, workspaceKey)).status).toBe(401);
      expect(
        (await me(gw.origin, organizationKey, cx.ids.workspace)).status,
      ).toBe(401);
      await cx.db.prisma.organizationMember.updateMany({
        where: membership,
        data: { status: "active" },
      });
      expect((await me(gw.origin, workspaceKey)).status).toBe(200);

      // A workspace key reaches its workspace only while that workspace is
      // in the key's own organization. Pointed at one of another
      // organization, the key is refused, and put back it works again.
      const outside = `${cx.ids.org}-outside`;
      const outsideWorkspace = `${cx.ids.workspace}-outside`;
      await cx.db.prisma.organization.create({
        data: { id: outside, name: outside, slug: outside },
      });
      await cx.db.prisma.workspace.create({
        data: {
          id: outsideWorkspace,
          name: outsideWorkspace,
          organizationId: outside,
        },
      });
      const workspaceRowId = `${cx.ids.workspace}-key`;
      await cx.db.prisma.managingKey.update({
        where: { id: workspaceRowId },
        data: { legacyWorkspaceId: outsideWorkspace },
      });
      expect((await me(gw.origin, workspaceKey)).status).toBe(401);
      await cx.db.prisma.managingKey.update({
        where: { id: workspaceRowId },
        data: { legacyWorkspaceId: cx.ids.workspace },
      });
      expect((await me(gw.origin, workspaceKey)).status).toBe(200);

      // An expired row stops its key, and a later date brings it back.
      await cx.db.prisma.managingKey.update({
        where: { id: workspaceRowId },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      expect((await me(gw.origin, workspaceKey)).status).toBe(401);
      await cx.db.prisma.managingKey.update({
        where: { id: workspaceRowId },
        data: { expiresAt: new Date(Date.now() + 3_600_000) },
      });
      expect((await me(gw.origin, workspaceKey)).status).toBe(200);

      // Revoking the row stops that key and leaves the other.
      const rows = await cx.db.prisma.managingKey.findMany({
        where: { organizationId: cx.ids.org },
        select: { id: true, legacyWorkspaceId: true },
      });
      const workspaceRow = rows.find((row) => row.legacyWorkspaceId !== null);
      expect(workspaceRow?.id).toBe(workspaceRowId);
      await cx.db.prisma.managingKey.update({
        where: { id: workspaceRowId },
        data: { revokedAt: new Date() },
      });
      expect((await me(gw.origin, workspaceKey)).status).toBe(401);
      expect(
        (await me(gw.origin, organizationKey, cx.ids.workspace)).status,
      ).toBe(200);
    },
  );
});
