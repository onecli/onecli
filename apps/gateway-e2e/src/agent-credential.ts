import { putAgentOnVaultProfile } from "./api.js";
import { E2E_PEPPER, newToken, storedHash } from "./credentials.js";
import type { Cx } from "./scenario.js";

/** The gateway env that checks `oc_` credentials with the suite's pepper. */
export const PEPPER = { CREDENTIAL_PEPPER_SECRET: E2E_PEPPER };

/** An `oc_agent_` credential for `agentId`, as the API stores it. */
export const credentialFor = async (
  cx: Cx,
  agentId: string,
): Promise<string> => {
  const made = newToken("oc_agent_");
  // One live credential per agent: this one replaces the seeded one.
  await cx.db.prisma.agentCredential.updateMany({
    where: { agentId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  await cx.db.prisma.agentCredential.create({
    data: {
      id: `${agentId}-cred-${made.tokenId}`,
      organizationId: cx.ids.org,
      agentId,
      tokenId: made.tokenId,
      secretHash: storedHash(made.token, E2E_PEPPER),
      createdVia: "connect",
      createdBy: "e2e",
    },
  });
  return made.token;
};

/** An `oc_agent_` credential for the scenario's agent, as the API stores it. */
export const agentCredential = (cx: Cx): Promise<string> =>
  credentialFor(cx, cx.ids.agent);

/**
 * A second vault in the scenario's organization, `<workspace>-<suffix>`, with
 * an agent on its profile and that agent's `oc_agent_` credential. Agents
 * with different access are on different vaults.
 */
export const agentOnNewVault = async (
  cx: Cx,
  suffix: string,
): Promise<{
  vault: string;
  agent: string;
  token: string;
  profile: string;
}> => {
  const vault = `${cx.ids.workspace}-${suffix}`;
  const agent = `${cx.ids.agent}-${suffix}`;
  await cx.db.prisma.workspace.create({
    data: { id: vault, name: vault, organizationId: cx.ids.org },
  });
  await cx.db.prisma.agent.create({
    data: { id: agent, workspaceId: vault, name: agent, identifier: agent },
  });
  const profile = await putAgentOnVaultProfile(cx, vault, agent);
  const token = await credentialFor(cx, agent);
  return { vault, agent, token, profile };
};
