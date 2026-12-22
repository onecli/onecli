import { Hono } from "hono";
import { db } from "@onecli/db";
import type { ApiEnv } from "../types";
import { authMiddleware, requireWorkspaceId } from "../middleware/auth";
import { parseOpenaiMetadata } from "../validations/secret";
import { buildCodexOAuthStub, CODEX_APIKEY_STUB } from "../lib/codex-stubs";

const KEYS_PAGE = 100;

/** The one value they all share, or undefined. */
const agreed = (values: Set<string | undefined>) => {
  const [only] = values;
  return values.size === 1 ? only : undefined;
};

const resolveCodexStub = async (
  workspaceId: string,
  organizationId: string,
) => {
  let hasAny = false;
  let allApiKey = true;
  const accountIds = new Set<string | undefined>();
  const planTypes = new Set<string | undefined>();

  // Every key counts, since one account more changes the answer, so read
  // them a page at a time and keep only what they say.
  for (let after: string | undefined; ; ) {
    const page = await db.secret.findMany({
      where: {
        deletedAt: null,
        // A paused service is never injected, so it has no say in the stub.
        enabled: true,
        type: "openai",
        OR: [{ workspaceId }, { organizationId }],
        ...(after !== undefined && { id: { gt: after } }),
      },
      select: { id: true, metadata: true },
      orderBy: { id: "asc" },
      take: KEYS_PAGE,
    });
    for (const { metadata } of page) {
      const meta = parseOpenaiMetadata(metadata);
      hasAny = true;
      if (meta?.authMode !== "api-key") allApiKey = false;
      if (meta?.authMode === "oauth") {
        accountIds.add(meta.accountId);
        planTypes.add(meta.planType);
      }
    }
    if (page.length < KEYS_PAGE) break;
    after = page.at(-1)?.id;
  }

  // If ALL OpenAI secrets are api-key mode, use the api-key stub.
  // Otherwise default to OAuth (covers: no secrets, mixed, or all oauth).
  allApiKey = hasAny && allApiKey;

  // The stub carries one ChatGPT account id and plan. Use each only when every
  // OAuth secret agrees on it; otherwise we can't know which one the gateway
  // will inject, so keep the placeholder account and leave the plan out.
  const accountId = agreed(accountIds);
  const planType = agreed(planTypes);

  return {
    agent: "codex",
    filePath: "~/.codex/auth.json",
    content: allApiKey
      ? CODEX_APIKEY_STUB
      : buildCodexOAuthStub({ accountId, planType }),
    authMode: allApiKey ? "api-key" : "oauth",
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
