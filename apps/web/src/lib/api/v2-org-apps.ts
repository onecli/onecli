import type { z } from "zod";
import type {
  orgAppSchema,
  orgAppSummarySchema,
} from "@onecli/api/lib/openapi/org-apps";
import { v2Delete, v2Get, v2Page, v2Put, type V2Page } from "./v2-client";

/**
 * `/v2/org/apps`: the apps an organization can bring its own OAuth app
 * for, and the organization's own settings for one of them.
 *
 * The organization is the one of the URL, sent by the client as it is for
 * every `/v2` call. A client secret is written and never read: an answer
 * says only whether one is stored (`hasClientSecret`).
 */
export type OrgAppSummary = z.infer<typeof orgAppSummarySchema>;
export type OrgApp = z.infer<typeof orgAppSchema>;
export type OrgAppField = OrgAppSummary["fields"][number];

/** An app's settings by field name, as its fields name them. */
export type OrgAppFields = Record<string, string>;

const pathOf = (provider: string): string =>
  `/org/apps/${encodeURIComponent(provider)}`;

/** Every app that takes an OAuth app of the organization's own, by name. */
export const list = (): Promise<V2Page<OrgAppSummary>> =>
  v2Page<OrgAppSummary>("/org/apps");

/** What the organization saved for one app, and what a change disconnects. */
export const read = (provider: string): Promise<OrgApp> =>
  v2Get<OrgApp>(pathOf(provider));

/**
 * Saves the organization's settings for one app. A secret field left out
 * keeps the stored secret.
 */
export const save = (provider: string, fields: OrgAppFields): Promise<OrgApp> =>
  v2Put<OrgApp>(pathOf(provider), { fields });

/** Removes the organization's settings for one app. */
export const remove = (provider: string): Promise<void> =>
  v2Delete(pathOf(provider));
