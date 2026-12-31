import type { z } from "zod";
import type { appSchema } from "@onecli/api/lib/openapi/apps";
import { v2Page, type V2Page } from "./v2-client";

/**
 * `GET /v2/apps`: the apps that can be connected, for Add service. The answer
 * says what an app is and whether its sign-in can start. It carries no
 * setting of the server and nothing of another organization.
 */
export type App = z.infer<typeof appSchema>;

/**
 * Every app, by name, in one page: the list is short and fixed. With a
 * vault, each app says whether the organization lets that vault connect it.
 */
export const list = (vaultId?: string): Promise<V2Page<App>> =>
  v2Page<App>("/apps", { vault: vaultId });

const ICON_PATH = /^\/icons\/[A-Za-z0-9._-]+$/;

/**
 * An app's icon as a path this site may draw, or null. Icons are files of
 * the dashboard under `/icons/`. Anything else (another site, another
 * folder, a `..`) is not drawn.
 */
export const iconPath = (path: string | null | undefined): string | null =>
  typeof path === "string" && ICON_PATH.test(path) && !path.includes("..")
    ? path
    : null;
