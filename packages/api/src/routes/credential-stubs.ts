import { Hono } from "hono";
import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import type { ApiEnv } from "../types";
import { authMiddleware, requireWorkspaceId } from "../middleware/auth";
import { parseOpenaiMetadata } from "../validations/secret";
import { buildCodexOAuthStub, CODEX_APIKEY_STUB } from "../lib/codex-stubs";
import { injectableSecretWhere } from "../services/injectable-secrets";

/** How many sign-ins are read: far more than a vault has. */
const SIGN_INS_READ = 100;

/** What they all say, or undefined when two differ or one says nothing. */
const agreed = (said: (string | null | undefined)[]): string | undefined => {
  const [first] = said;
  return first && said.every((one) => one === first) ? first : undefined;
};

/**
 * Codex's stub for a vault, by the OpenAI keys the gateway may put on its
 * sessions' calls. Which of them a session uses is not known here, so the
 * stub names a ChatGPT account, or its plan, only when every sign-in has it.
 */
const resolveCodexStub = async (
  workspaceId: string,
  organizationId: string,
) => {
  const keys: Prisma.SecretWhereInput = {
    AND: [
      await injectableSecretWhere(workspaceId, organizationId),
      { type: "openai", enabled: true, deletedAt: null },
    ],
  };
  const rows = await db.secret.findMany({
    where: {
      AND: [keys, { metadata: { path: ["authMode"], equals: "oauth" } }],
    },
    select: { metadata: true },
    take: SIGN_INS_READ,
  });
  const signIns = rows.map(({ metadata }) => parseOpenaiMetadata(metadata));
  // A sign-in left unread could be for another account: then none is named.
  const account =
    signIns.length < SIGN_INS_READ
      ? {
          accountId: agreed(signIns.map((meta) => meta?.accountId)),
          planType: agreed(signIns.map((meta) => meta?.planType)),
        }
      : {};
  // A vault with no key, or with both kinds, gets the sign-in's stub.
  const apiKeysOnly =
    signIns.length === 0 &&
    (await db.secret.findFirst({ where: keys, select: { id: true } })) !== null;

  return {
    agent: "codex",
    filePath: "~/.codex/auth.json",
    content: apiKeysOnly ? CODEX_APIKEY_STUB : buildCodexOAuthStub(account),
    authMode: apiKeysOnly ? "api-key" : "oauth",
    permissions: "0600",
  };
};

export const credentialStubRoutes = () => {
  const app = new Hono<ApiEnv>();
  app.use("*", authMiddleware);

  // GET /credential-stubs/:agent
  app.get("/:agent", async (c) => {
    const agent = c.req.param("agent");
    if (agent !== "codex") {
      return c.json({ error: `No credential stub for agent "${agent}"` }, 404);
    }
    const auth = c.get("auth");
    const stub = await resolveCodexStub(
      requireWorkspaceId(auth),
      auth.organizationId,
    );
    return c.json(stub);
  });

  // GET /credential-stubs — list available agents
  app.get("/", (c) => {
    return c.json({ agents: ["codex"] });
  });

  return app;
};
