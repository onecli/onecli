import type { AccessRequest } from "@/lib/api/v2-access-requests";
import type { App } from "@/lib/api/v2-apps";
import type { Service } from "@/lib/api/v2-services";
import {
  llmProviderById,
  type AddServiceStart,
} from "@/lib/screens/add-service/add-service-words";

const MINUTE_S = 60;
const HOUR_S = 60 * MINUTE_S;
const DAY_S = 24 * HOUR_S;

const counted = (n: number, one: string): string =>
  `${n} ${n === 1 ? one : `${one}s`}`;

/**
 * A length of time in words: "45 minutes", "2 hours", "1 day", "1 day and
 * 6 hours". The largest two units that are not zero, so the words stay
 * true to what is asked and short enough to read.
 */
export const durationWords = (seconds: number): string => {
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / DAY_S);
  const hours = Math.floor((total % DAY_S) / HOUR_S);
  const minutes = Math.floor((total % HOUR_S) / MINUTE_S);
  const parts = [
    days > 0 ? counted(days, "day") : null,
    hours > 0 ? counted(hours, "hour") : null,
    minutes > 0 ? counted(minutes, "minute") : null,
  ].filter((part): part is string => part !== null);
  if (parts.length === 0) return "less than a minute";
  return parts.slice(0, 2).join(" and ");
};

/**
 * What a request names when the vault has no such service: an app by its
 * catalogue name ("GitHub"), an LLM provider by its name ("Anthropic"),
 * else the id or host as the session sent it.
 */
export const wantedName = (
  wanted: string,
  apps: readonly App[] | undefined,
): string =>
  apps?.find((app) => app.id === wanted)?.name ??
  llmProviderById(wanted)?.name ??
  wanted;

/** Where Add service starts for what a request named: on the app when the
 *  catalogue knows it, on the LLM key tab for an LLM provider (its keys
 *  are not apps), else on a key for that host. */
export const addStartFor = (
  wanted: string,
  apps: readonly App[] | undefined,
): AddServiceStart => {
  if (apps?.some((app) => app.id === wanted)) return { app: wanted };
  if (llmProviderById(wanted)) return { llm: true };
  return wanted.includes(".") ? { host: wanted } : { app: wanted };
};

/**
 * The services a session can be given that answer what a request named:
 * an app or provider of that id, or a service for that host. `services`
 * is what a picker lists (the vault's own and the shared ones it may
 * use). What the session lists already (`has`) is left out, as is a
 * shared service no session can be given now: the API counts the same
 * way. By name, so the same request always lists them the same way. One:
 * Allow gives it. Several (two GitHub connections, say): the person
 * picks which.
 */
export const servicesForWanted = <
  T extends Pick<Service, "id" | "app" | "name"> & {
    hosts?: readonly string[];
    shared?: { usable: boolean };
  },
>(
  wanted: string,
  services: readonly T[] | undefined,
  has: ReadonlySet<string> = new Set(),
): T[] =>
  [...(services ?? [])]
    .filter(
      (service) =>
        (service.app === wanted || service.hosts?.includes(wanted) === true) &&
        service.shared?.usable !== false &&
        !has.has(service.id),
    )
    .sort((a, b) => a.name.localeCompare(b.name));

/**
 * What a session asks for, as the end of "<session> asks ...": "to use
 * GitHub", "for 2 more hours". The words are built here from the request's
 * fields: nothing an agent wrote is read as more than a name.
 */
export const asksFor = (
  request: Pick<AccessRequest, "kind" | "service" | "wanted" | "moreSeconds">,
  apps?: readonly App[],
): string => {
  if (request.kind === "time")
    return request.moreSeconds === null
      ? "for more time"
      : `for ${durationWords(request.moreSeconds)} more`;
  if (request.service) return `to use ${request.service.name}`;
  if (request.wanted) return `to use ${wantedName(request.wanted, apps)}`;
  return "to use a service that is no longer in this vault";
};

/** How a request ended, for one that is answered or expired. */
export const ACCESS_STATUS_WORDS: Record<AccessRequest["status"], string> = {
  pending: "Waiting",
  allowed: "Allowed",
  denied: "Denied",
  expired: "Expired",
};

/** Why an answer was refused, in words for the card. */
export const answerRefusalWords = (status: number | null): string => {
  if (status === 409)
    return "This request was already answered, or it expired. Nothing was changed.";
  if (status === 422)
    return "Choose which service to give it, then allow again.";
  if (status === 403 || status === 404)
    return "This request is no longer here, or you can no longer use its vault.";
  return "Could not answer the request. Try again.";
};

/**
 * "1 access request waiting on you", "3 access requests waiting on you".
 * `more`: the API has further pages, so the count is said as "50+", never
 * as if it were all of them.
 */
export const waitingAccessTitle = (count: number, more = false): string =>
  `${count}${more ? "+" : ""} access ${count === 1 && !more ? "request" : "requests"} waiting on you`;

/** The organization's shared services could not be read, and none of the
 *  vault's own answers the request: one of the shared ones may. */
export const SHARED_UNREAD =
  "Could not load the services your organization shares with this vault, so one of them may answer this. Reload the page to try again.";
