import { describe, expect } from "vitest";

import { useApiServices } from "../src/api.js";
import { scenario, type Cx } from "../src/scenario.js";
import { startSession } from "../src/session.js";

/**
 * The suite's own session and vault rows against the API's.
 *
 * Every scenario's main session is written by hand (`seedSession`), on a
 * vault written by hand (`seedVault`): their ids and the session's token
 * come from the test's nonce, and the API's writers make their own. A
 * hand-written row is only worth testing against if it is the row the
 * product writes. This holds each beside the row the API's writer makes
 * (`startAgentSessionInTx`, `createVaultInTx`), field by field.
 *
 * Left out, each for a reason: the ids, names and the session's token
 * (each writer makes its own), and the times. The session's list is not
 * here: the suite writes it through the API's own service.
 *
 * No gateway runs here: this is about rows.
 */

/** A row without the fields each writer makes its own. */
const without = (
  row: object,
  own: ReadonlyArray<string>,
): Record<string, unknown> =>
  Object.fromEntries(Object.entries(row).filter(([key]) => !own.includes(key)));

/** A vault, its link to its access profile, and the profile. */
const vaultShape = async (cx: Cx, vaultId: string) => {
  const vault = await cx.db.prisma.workspace.findUniqueOrThrow({
    where: { id: vaultId },
    include: { accessProfile: { include: { profile: true } } },
  });
  const link = vault.accessProfile;
  return {
    vault: without(vault, [
      "id",
      "name",
      "slug",
      "createdAt",
      "updatedAt",
      "accessProfile",
    ]),
    link:
      link === null
        ? null
        : {
            organizationId: link.organizationId,
            profile: without(link.profile, ["id", "createdAt"]),
          },
  };
};

describe("the suite's session and vault rows are the API's", () => {
  scenario("a vault, its access profile and their link", async (cx) => {
    await cx.seed({});
    await useApiServices(cx);
    const vaults = await import("@onecli/api/services/access-profile-service");
    const made = await cx.db.prisma.$transaction((tx) =>
      vaults.createVaultInTx(tx, cx.ids.org, {
        id: `${cx.ids.vault}-api`,
        name: "made by the api",
      }),
    );

    const api = await vaultShape(cx, made.id);
    // The control: the API's vault has its profile.
    expect(api.link).not.toBeNull();
    expect(await vaultShape(cx, cx.ids.vault)).toEqual(api);
  });

  scenario("an agent session", async (cx) => {
    await cx.seed({});
    const made = await startSession(cx, "api");

    const shape = async (id: string) =>
      without(
        await cx.db.prisma.agentSession.findUniqueOrThrow({ where: { id } }),
        ["id", "name", "tokenId", "secretHash", "createdAt", "lastUsedAt"],
      );
    expect(await shape(cx.ids.session)).toEqual(await shape(made.id));
  });
});
