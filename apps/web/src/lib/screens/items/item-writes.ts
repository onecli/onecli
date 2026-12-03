import { V2ApiError } from "@/lib/api/v2-client";

export type ItemWrite =
  | "rename"
  | "move"
  | "delete"
  | "permissions"
  | "restore"
  | "destroy"
  | "plainHttp"
  | "replaceValue";

export interface ItemWriteProblem {
  message: string;
  /** To quote when asking for help. Only on a failure we cannot explain. */
  requestId: string | null;
}

/**
 * A write a screen hands to a dialog or a section: the screen's own
 * mutation, so one dialog saves a vault's item or an organization's shared
 * item. The dialog sends it and draws its state.
 */
export interface ScreenWrite<TInput> {
  mutateAsync: (input: TInput) => Promise<unknown>;
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  reset: () => void;
}

const FAILED: Record<ItemWrite, string> = {
  rename: "Could not rename the item. Nothing changed. Try again.",
  move: "Could not move the item. Nothing changed. Try again.",
  delete: "Could not delete the item. Nothing changed. Try again.",
  permissions: "Could not save. Your changes are still here. Try again.",
  restore: "Could not restore the item. Nothing changed. Try again.",
  destroy: "Could not delete the item forever. Nothing changed. Try again.",
  plainHttp: "Could not change plain HTTP. Nothing changed. Try again.",
  replaceValue: "Could not replace the value. Nothing changed. Try again.",
};

/**
 * What to tell the person when an item write is refused. The sentences are
 * written here, by status, and not copied from the API's message.
 *
 * `asks` says the permissions being saved hold a "Needs approval": the API
 * answers 403 for that when the organization cannot use approvals, with
 * the same status as "not your vault", so the sentence names both.
 */
export const itemWriteProblem = (
  error: unknown,
  write: ItemWrite,
  { asks = false }: { asks?: boolean } = {},
): ItemWriteProblem => {
  if (!(error instanceof V2ApiError))
    return { message: FAILED[write], requestId: null };
  const known = (message: string) => ({ message, requestId: null });
  switch (error.status) {
    case 403:
      if (write === "restore")
        return known(
          "Not restored. Either you may not change this vault, or this organization has reached its limit of items.",
        );
      if (write === "move")
        return known(
          "You do not have permission to move this item to that vault.",
        );
      if (write === "permissions" && asks)
        return known(
          'Not saved. Either you may not change this vault, or "Needs approval" is not available to this organization.',
        );
      return known("You do not have permission to change this item.");
    case 404:
      if (write === "restore" || write === "destroy")
        return known(
          "This item is no longer in Recently deleted. It was restored or deleted forever.",
        );
      return known(
        write === "move"
          ? "This item, or the vault you picked, no longer exists."
          : "This item no longer exists.",
      );
    case 409:
      // One status for two reasons, and the API's sentence is not shown.
      if (write === "rename")
        return known(
          "This vault already has an item with this name. Pick another.",
        );
      if (write === "move")
        return known(
          "This item cannot be moved there. Either that vault already has an item with this name, or a rule names this key.",
        );
      if (write === "restore")
        return known(
          "This vault already has an item with this name. Rename that item, then restore this one.",
        );
      if (write === "destroy")
        return known("This item was restored, so it was not deleted forever.");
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
          "These permissions no longer fit this item. Reload the page and try again.",
        );
      if (write === "replaceValue")
        return known(
          "This value cannot be used for this key. A key read from 1Password is changed in 1Password, and a key sent in the URL path cannot hold / ? # % or spaces.",
        );
      break;
  }
  return { message: FAILED[write], requestId: error.requestId };
};
