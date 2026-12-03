"use client";

import { useId, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { Label } from "@onecli/ui/components/label";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { Switch } from "@onecli/ui/components/switch";
import { cn } from "@onecli/ui/lib/utils";
import type {
  Item,
  ItemPermissions,
  PermissionLevel,
  PermissionsWrite,
} from "@/lib/api/v2-items";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import {
  itemWriteProblem,
  type ItemWriteProblem,
  type ScreenWrite,
} from "./item-writes";
import { LevelControl } from "./level-control";
import { PermissionGroup } from "./permission-group";
import { PermissionToolRow } from "./permission-tool-row";
import {
  NO_EDITS,
  draftOf,
  groupsOf,
  isOn,
  matching,
  sameDraft,
  switchedOff,
  switchedOn,
  withEdits,
  writeOf,
  type PermissionEdits,
} from "./permissions-draft";

export interface ItemPermissionsEditorProps<TInput> {
  item: Pick<Item, "kind" | "name">;
  /** The vault these permissions are for, for the note. Null while it is
   *  not known. */
  vaultName: string | null;
  /** The screen's read of the permissions. */
  permissions: Pick<
    UseQueryResult<ItemPermissions, unknown>,
    "data" | "error" | "isPending" | "isFetching" | "refetch"
  >;
  /** The screen's save, and what it is sent for the permissions chosen. */
  save: ScreenWrite<TInput>;
  input: (write: PermissionsWrite) => TInput;
  /** A refused save in words. A vault's item's, unless the screen has its
   *  own. `asks`: what was saved holds a "Needs approval". */
  problemOf?: (error: unknown, asks: boolean) => ItemWriteProblem;
  /**
   * card: its own bordered card with a heading and the note. sheet: fills
   * a sheet whose header already names the item and says the note, with a
   * footer that is always there and Save off until something changed.
   */
  layout?: "card" | "sheet";
  /** In a sheet: Cancel with nothing changed closes it. */
  onCancel?: () => void;
}

const permissionsProblem = (error: unknown, asks: boolean) =>
  itemWriteProblem(error, "permissions", { asks });

/** An app with more tools than this gets a search field. */
const SEARCH_FROM = 8;

const SKELETON_ROWS = [0, 1, 2];

/** When the vault's permissions reach its agents, as the note says it. */
export const permissionsNote = (vaultName: string | null) =>
  `Applies to every agent connected to ${vaultName ?? "this vault"}, from its next request after you save.`;

/**
 * What agents may do with one item on one vault, changed right here: a
 * level for each of an app's tools and for every other request, or one
 * level for a key. Nothing is sent until Save, and a refused save keeps
 * what was chosen. The screen reads and saves: a vault's own item, or an
 * organization's item shared with the vault.
 */
export const ItemPermissionsEditor = <TInput,>({
  item,
  vaultName,
  permissions,
  save,
  input,
  problemOf = permissionsProblem,
  layout = "card",
  onCancel,
}: ItemPermissionsEditorProps<TInput>) => {
  const inSheet = layout === "sheet";
  const [edits, setEdits] = useState<PermissionEdits>(NO_EDITS);
  const [query, setQuery] = useState("");
  const headingId = useId();
  const switchId = useId();

  const read = permissions.data;
  const draft = read ? withEdits(read, edits) : null;
  const changed = read && draft ? !sameDraft(draft, draftOf(read)) : false;
  const on = draft ? isOn(draft) : true;
  const groups = read ? groupsOf(read) : [];
  // The API may name and describe each tool; a row without them shows the id.
  const about = new Map(
    (read?.tools ?? []).map((tool) => [
      tool.tool,
      { name: tool.name, description: tool.description },
    ]),
  );
  const toolCount = read?.tools.length ?? 0;
  const isKey = item.kind !== "app";
  const rowsOff = !on || save.isPending;

  const change = (next: PermissionEdits) => {
    // A new choice: the last refusal was about the old one.
    if (save.isError) save.reset();
    setEdits(next);
  };
  const setTools = (tools: string[], level: PermissionLevel) =>
    change({
      ...edits,
      tools: {
        ...edits.tools,
        ...Object.fromEntries(tools.map((tool) => [tool, level])),
      },
    });
  const setItem = (level: PermissionLevel) => change({ ...edits, item: level });

  const submit = () => {
    if (!draft || save.isPending) return;
    save
      .mutateAsync(input(writeOf(draft)))
      .then(() => setEdits(NO_EDITS))
      .catch(() => undefined);
  };

  const asks =
    draft !== null &&
    (draft.item === "ask" ||
      Object.values(draft.tools).some((level) => level === "ask"));
  const problem = save.isError ? problemOf(save.error, asks) : null;

  const shown = groups.map((group) => ({
    ...group,
    tools: matching(group.tools, query),
  }));
  const otherShown =
    query.trim() === "" ||
    "other requests".includes(query.trim().toLowerCase());
  const nothingMatches =
    read !== undefined &&
    shown.every((group) => group.tools.length === 0) &&
    !otherShown;

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={permissions.isPending}
      className={cn(
        "bg-card w-full",
        inSheet
          ? "flex min-h-0 flex-1 flex-col"
          : "max-w-2xl rounded-lg border",
      )}
    >
      {inSheet ? (
        // The sheet's own header names the item and says the note.
        <h2 id={headingId} className="sr-only">
          What agents may do
        </h2>
      ) : (
        <header className="flex flex-wrap items-center gap-3 border-b px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <h2 id={headingId} className="text-sm font-medium">
              What agents may do
            </h2>
            <p className="text-muted-foreground text-xs">
              {permissionsNote(vaultName)}
            </p>
          </div>
          {isKey || !read ? null : (
            <div className="flex items-center gap-2">
              <Label
                htmlFor={switchId}
                className="text-muted-foreground text-xs font-normal"
              >
                Agents may use this item
              </Label>
              <Switch
                id={switchId}
                checked={on}
                disabled={save.isPending}
                onCheckedChange={(next) =>
                  change(next ? switchedOn(item.kind, read) : switchedOff(read))
                }
              />
            </div>
          )}
        </header>
      )}

      <div
        className={cn(
          inSheet
            ? "min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-6 py-5"
            : !isKey && read && "space-y-6 p-3",
        )}
      >
        {permissions.isPending ? (
          <div className={cn("space-y-2", !inSheet && "p-3")}>
            <span className="sr-only">Loading permissions</span>
            {SKELETON_ROWS.map((row) => (
              <div key={row} className="flex items-center gap-4">
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-32" />
                  <Skeleton className="h-3 w-48" />
                </div>
                <Skeleton className="h-8 w-24" />
              </div>
            ))}
          </div>
        ) : !read || !draft ? (
          <div className={cn(!inSheet && "p-3")}>
            <ScreenError
              title="Could not load the permissions"
              requestId={requestIdOf(permissions.error)}
              onRetry={() => void permissions.refetch()}
              retrying={permissions.isFetching}
            />
          </div>
        ) : isKey ? (
          <div
            className={cn(
              "flex flex-wrap items-center justify-between gap-3",
              inSheet ? "py-1" : "px-3 py-3",
            )}
          >
            <p className="text-sm">
              {draft.item === null
                ? "Not set yet. Pick what agents may do with this key."
                : "Every request that uses this key."}
            </p>
            <LevelControl
              label={`What agents may do with ${item.name}`}
              value={draft.item}
              onValueChange={setItem}
              disabled={save.isPending}
              showLabels
            />
          </div>
        ) : (
          <>
            {toolCount > SEARCH_FROM ? (
              <InputGroup className="h-8">
                <InputGroupAddon>
                  <Search aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  type="search"
                  placeholder="Find a tool"
                  aria-label="Find a tool"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </InputGroup>
            ) : null}
            {shown.map((group) =>
              group.tools.length === 0 ? null : (
                <PermissionGroup
                  key={group.id}
                  title={group.title}
                  tools={group.tools.map((id) => ({
                    id,
                    name: about.get(id)?.name,
                    description: about.get(id)?.description,
                  }))}
                  draft={draft}
                  disabled={rowsOff}
                  onSet={setTools}
                />
              ),
            )}
            {otherShown ? (
              <section
                aria-label={toolCount === 0 ? "Requests" : "Not listed above"}
              >
                <div className="border-b pb-2">
                  <h3 className="text-sm font-medium">
                    {toolCount === 0 ? "Requests" : "Not listed above"}
                  </h3>
                </div>
                <ul>
                  <PermissionToolRow
                    name={toolCount === 0 ? "Every request" : "Other requests"}
                    description={
                      toolCount === 0
                        ? "This app lists no tools: one level for every request."
                        : "A request that is none of the tools above."
                    }
                    value={draft.item}
                    disabled={rowsOff}
                    onValueChange={setItem}
                  />
                </ul>
              </section>
            ) : null}
            {nothingMatches ? (
              <p className="text-muted-foreground py-4 text-sm">
                No tool matches.
              </p>
            ) : null}
          </>
        )}
      </div>

      {changed || inSheet ? (
        <footer
          className={cn(
            "flex flex-wrap items-center justify-end gap-2 border-t px-3 py-2.5",
            inSheet && "bg-card sticky bottom-0 mt-auto px-6 py-4",
          )}
        >
          {problem ? (
            <p role="alert" className="text-destructive mr-auto text-xs">
              {problem.message}
              <RequestIdLine requestId={problem.requestId} />
            </p>
          ) : changed ? (
            <p className="text-muted-foreground mr-auto text-xs">
              Not saved yet.
            </p>
          ) : null}
          <Button
            variant="outline"
            size={inSheet ? "default" : "sm"}
            disabled={save.isPending}
            onClick={() => (changed ? change(NO_EDITS) : onCancel?.())}
          >
            Cancel
          </Button>
          <Button
            variant={inSheet ? "default" : "brand"}
            size={inSheet ? "default" : "sm"}
            loading={save.isPending}
            disabled={!changed}
            onClick={submit}
          >
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </footer>
      ) : null}
    </section>
  );
};
