import type { z } from "zod";
import type {
  createOrgRuleBodySchema,
  orgRuleSchema,
  updateOrgRuleBodySchema,
} from "@onecli/api/lib/openapi/org-rules";
import type { QueryKeys } from "./keys";
import {
  v2Delete,
  v2Get,
  v2Page,
  v2Patch,
  v2Post,
  type V2Page,
} from "./v2-client";
import { NAMES_PAGE_SIZE, type Named } from "./v2-usage";

/**
 * `/v2/org/rules`: the organization's rules, on top of every vault's
 * permissions. Admins and owners only: the API refuses anyone else. The
 * type imports keep the server's zod schemas out of the browser bundle.
 */
export type OrgRule = z.infer<typeof orgRuleSchema>;
export type OrgRuleCreate = z.infer<typeof createOrgRuleBodySchema>;
export type OrgRuleUpdate = z.infer<typeof updateOrgRuleBodySchema>;

/**
 * The keys of this module, under the organization's `/v2` root so one sweep
 * of the root reaches them. Kept here, not in `keys.ts`, so this screen
 * owns them.
 */
export const orgRuleKeys = (queryKeys: QueryKeys) => {
  const root = () => [...queryKeys.v2.root(), "org-rules"] as const;
  return {
    root,
    list: () => [...root(), "list"] as const,
    ruleVaults: () => [...root(), "rule-vaults"] as const,
  };
};

const path = (id: string) => `/org/rules/${encodeURIComponent(id)}`;

/** Every rule, first read first. The API answers them in one page. */
export const list = (): Promise<V2Page<OrgRule>> =>
  v2Get<V2Page<OrgRule>>("/org/rules");

/** A new rule. One key per dialog, so a retried create makes one rule. */
export const create = (
  body: OrgRuleCreate,
  idempotencyKey: string,
): Promise<OrgRule> => v2Post<OrgRule>("/org/rules", body, { idempotencyKey });

/** Changes the fields sent and leaves the rest. */
export const update = (id: string, body: OrgRuleUpdate): Promise<OrgRule> =>
  v2Patch<OrgRule>(path(id), body);

export const remove = (id: string): Promise<void> => v2Delete(path(id));

/**
 * The vaults a rule may name, by name: the first vaults the person can use,
 * without their personal vault. A rule never names a personal vault.
 */
export const ruleVaults = async (): Promise<Named[]> => {
  const page = await v2Page<Named>("/vaults", {
    personal: "false",
    limit: String(NAMES_PAGE_SIZE),
  });
  return page.data.map(({ id, name }) => ({ id, name }));
};
