import type { OrgAppSummary } from "@/lib/api/v2-org-apps";
import { orgAppPath } from "@/lib/navigation";
import {
  appClient,
  type AppClient,
} from "@/lib/screens/org-apps/org-app-words";

/**
 * The way from Add service to the settings page of an app's OAuth app.
 *
 * Who may see that page is the API's answer: the list of own apps is read,
 * and only an app that list holds gets a link. A person the API refuses
 * has no list, so no link, and sees Add service as it is without one.
 */
export interface OwnAppLink {
  /** Whose OAuth app the app's sign-ins use. */
  client: AppClient;
  /** The app's page under the organization's settings. */
  href: string;
}

export const ownAppLink = (
  orgId: string,
  apps: readonly OrgAppSummary[] | undefined,
  appId: string,
): OwnAppLink | null => {
  const own = apps?.find((app) => app.provider === appId);
  return own
    ? { client: appClient(own), href: orgAppPath(orgId, own.provider) }
    : null;
};

/** The line under a picked app: a sentence, and the words of its link. */
export interface OwnAppWords {
  sentence: string;
  link: string;
}

/**
 * What the line says. An app that cannot sign in yet has no line here: it
 * is not picked, and its tile is the link.
 */
export const ownAppWords = (client: AppClient): OwnAppWords | null => {
  switch (client) {
    case "server":
      return { sentence: "Uses OneCLI's OAuth app.", link: "Use your own" };
    case "own":
      return {
        sentence: "Uses your organization's own OAuth app.",
        link: "Change it",
      };
    case "own_off":
    case "own_no_secret":
      return {
        sentence:
          "Uses OneCLI's OAuth app. Your organization's own is not in use.",
        link: "See why",
      };
    case "none":
      return null;
  }
};
