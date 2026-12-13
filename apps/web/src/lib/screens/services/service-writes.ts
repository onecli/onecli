import { V2ApiError } from "@/lib/api/v2-client";

/** Every write a service screen makes. */
export const SERVICE_WRITES = [
  "rename",
  "move",
  "delete",
  "permissions",
  "restore",
  "destroy",
  "plainHttp",
  "replaceValue",
] as const;

export type ServiceWrite = (typeof SERVICE_WRITES)[number];

export interface ServiceWriteProblem {
  message: string;
  /** To quote when asking for help. Only on a failure we cannot explain. */
  requestId: string | null;
}

/**
 * A write a screen hands to a dialog or a section: the screen's own
 * mutation, so one dialog saves a vault's service or an organization's shared
 * service. The dialog sends it and draws its state.
 */
export interface ScreenWrite<TInput> {
  mutateAsync: (input: TInput) => Promise<unknown>;
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  reset: () => void;
}

const FAILED: Record<ServiceWrite, string> = {
  rename: "Could not rename the service. Nothing changed. Try again.",
  move: "Could not move the service. Nothing changed. Try again.",
  delete: "Could not delete the service. Nothing changed. Try again.",
  permissions: "Could not save. Your changes are still here. Try again.",
  restore: "Could not restore the service. Nothing changed. Try again.",
  destroy: "Could not delete the service forever. Nothing changed. Try again.",
  plainHttp: "Could not change plain HTTP. Nothing changed. Try again.",
  replaceValue: "Could not replace the value. Nothing changed. Try again.",
};

/**
 * What to tell the person when a service write is refused. The sentences are
 * written here, by status, and not copied from the API's message.
 *
 * `asks` says the permissions being saved hold a "Needs approval": the API
 * answers 403 for that when the organization cannot use approvals, with
 * the same status as "not your vault", so the sentence names both.
 */
export const serviceWriteProblem = (
  error: unknown,
  write: ServiceWrite,
  { asks = false }: { asks?: boolean } = {},
): ServiceWriteProblem => {
  if (!(error instanceof V2ApiError))
    return { message: FAILED[write], requestId: null };
  const known = (message: string) => ({ message, requestId: null });
  switch (error.status) {
    case 403:
      if (write === "restore")
        return known(
          "Not restored. Either you may not change this vault, or this organization has reached its limit of services.",
        );
      if (write === "move")
        return known(
          "You do not have permission to move this service to that vault.",
        );
      if (write === "permissions" && asks)
        return known(
          'Not saved. Either you may not change this vault, or "Needs approval" is not available to this organization.',
        );
      return known("You do not have permission to change this service.");
    case 404:
      if (write === "restore" || write === "destroy")
        return known(
          "This service is no longer in Recently deleted. It was restored or deleted forever.",
        );
      return known(
        write === "move"
          ? "This service, or the vault you picked, no longer exists."
          : "This service no longer exists.",
      );
    case 409:
      // One status for two reasons, and the API's sentence is not shown.
      if (write === "rename")
        return known(
          "This vault already has a service with this name. Pick another.",
        );
      if (write === "move")
        return known(
          "This service cannot be moved there. Either that vault already has a service with this name, or a rule names this key.",
        );
      if (write === "restore")
        return known(
          "This vault already has a service with this name. Rename that service, then restore this one.",
        );
      if (write === "destroy")
        return known(
          "This service was restored, so it was not deleted forever.",
        );
      if (write === "replaceValue")
        return known(
          "This key changed since you opened it. Reload the page to see the new version, then try again.",
        );
      break;
    case 422:
      if (write === "move")
        return known(
          "A connected app cannot be moved. Connect it again in the other vault.",
        );
      if (write === "permissions")
        return known(
          "These permissions no longer fit this service. Reload the page and try again.",
        );
      if (write === "replaceValue")
        return known(
          "This value cannot be used for this key. A key read from 1Password is changed in 1Password, and a key sent in the URL path cannot hold / ? # % or spaces.",
        );
      break;
  }
  return { message: FAILED[write], requestId: error.requestId };
};
