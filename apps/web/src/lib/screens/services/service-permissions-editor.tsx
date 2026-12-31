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
import { Switch } from "@onecli/ui/components/switch";
import { cn } from "@onecli/ui/lib/utils";
import type {
  Service,
  ServicePermissions,
  PermissionLevel,
  PermissionsWrite,
} from "@/lib/api/v2-services";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import {
  serviceWriteProblem,
  type ServiceWriteProblem,
  type ScreenWrite,
} from "./service-writes";
import { LevelControl } from "./level-control";
import { PermissionGroup } from "./permission-group";
import { PermissionToolRow } from "./permission-tool-row";
import {
  NO_EDITS,
  asksAnywhere,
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
import { ServicePermissionsSkeleton } from "./service-permissions-skeleton";
import { SERVICE_NEVER_NOTE, otherRowsOf, toolsSet } from "./service-words";

export interface ServicePermissionsEditorProps<TInput> {
  service: Pick<Service, "kind" | "name" | "permissionSummary">;
  /** The vault these permissions are for, for the note. Null while it is
   *  not known. */
  vaultName: string | null;
  /** The screen's read of the permissions. */
  permissions: Pick<
    UseQueryResult<ServicePermissions, unknown>,
    "data" | "error" | "isPending" | "isFetching" | "refetch"
  >;
  /** The screen's save, and what it is sent for the permissions chosen. */
  save: ScreenWrite<TInput>;
  input: (write: PermissionsWrite) => TInput;
  /** A refused save in words. A vault's service's, unless the screen has its
   *  own. `asks`: what was saved holds a "Needs approval". */
  problemOf?: (error: unknown, asks: boolean) => ServiceWriteProblem;
  /**
   * card: its own bordered card with a heading and the note. sheet: fills
   * a tab of the service's panel, which already names the service and says
   * the note, with a footer that is always there and Save off until
   * something changed.
   */
  layout?: "card" | "sheet";
  /** In the panel: Cancel with nothing changed closes it. */
  onCancel?: () => void;
}

const permissionsProblem = (error: unknown, asks: boolean) =>
  serviceWriteProblem(error, "permissions", { asks });

/** An app with more tools than this gets a search field. */
const SEARCH_FROM = 8;

/** When the vault's permissions reach its agent sessions, as the note
 *  says it. */
export const permissionsNote = (vaultName: string | null) =>
  `Applies to every agent session on ${vaultName ?? "this vault"}, from its next request after you save.`;

/**
 * What agents may do with one service on one vault, changed right here: a
 * level for each of an app's tools, one for other reads and one for other
 * writes (or one for every other request, where the method does not tell
 * them apart), or one level for a key. Nothing is sent until Save, and a
 * refused save keeps what was chosen. The screen reads and saves: a vault's
 * own service, or an organization's service shared with the vault.
 */
export const ServicePermissionsEditor = <TInput,>({
  service,
  vaultName,
  permissions,
  save,
  input,
  problemOf = permissionsProblem,
  layout = "card",
  onCancel,
}: ServicePermissionsEditorProps<TInput>) => {
  const inSheet = layout === "sheet";
  const [edits, setEdits] = useState<PermissionEdits>(NO_EDITS);
  const [query, setQuery] = useState("");
  const headingId = useId();
  const switchId = useId();

  const read = permissions.data;
  const saved = read ? draftOf(read) : null;
  const draft = read ? withEdits(read, edits) : null;
  const changed = saved && draft ? !sameDraft(draft, saved) : false;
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
  // From the list's row: known before the permissions land.
  const { permissionSummary } = service;
  const isKey = service.kind !== "app";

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
  const setService = (level: PermissionLevel) =>
    change({ ...edits, service: level });

  const submit = () => {
    if (!draft || save.isPending) return;
    save
      .mutateAsync(input(writeOf(draft)))
      .then(() => setEdits(NO_EDITS))
      .catch(() => undefined);
  };

  const asks = draft !== null && asksAnywhere(draft);
  const problem = save.isError ? problemOf(save.error, asks) : null;

  const shown = groups.map((group) => ({
    ...group,
    tools: matching(group.tools, query),
  }));
  const typed = query.trim().toLowerCase();
  const others = otherRowsOf({
    split: read?.otherSplit === true,
    listsTools: toolCount > 0,
  }).filter((row) => row.name.toLowerCase().includes(typed));
  const nothingMatches =
    read !== undefined &&
    shown.every((group) => group.tools.length === 0) &&
    others.length === 0;

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={permissions.isPending}
      className={cn(
        "w-full",
        inSheet
          ? "flex min-h-0 flex-1 flex-col"
          : "bg-card max-w-2xl rounded-lg border",
      )}
    >
      {inSheet ? (
        // The panel names the service and says the note.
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
                Agent sessions may use this service
              </Label>
              <Switch
                id={switchId}
                checked={on}
                disabled={save.isPending}
                onCheckedChange={(next) =>
                  change(
                    next ? switchedOn(service.kind, read) : switchedOff(read),
                  )
                }
              />
            </div>
          )}
        </header>
      )}

      <div
        className={cn(
          inSheet
            ? "min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain p-4"
            : !isKey && read && "space-y-6 p-3",
        )}
      >
        {permissions.isPending ? (
          <ServicePermissionsSkeleton
            isKey={isKey}
            inSheet={inSheet}
            reads={toolsSet(permissionSummary.read)}
            writes={toolsSet(permissionSummary.write)}
            searchable={toolsSet(permissionSummary) > SEARCH_FROM}
          />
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
              {draft.service === null
                ? "Not set yet. Agent sessions get nothing from this key until you pick a level."
                : draft.service === "never"
                  ? SERVICE_NEVER_NOTE
                  : "Every request that uses this key."}
            </p>
            <LevelControl
              label={`What agents may do with ${service.name}`}
              value={draft.service}
              onValueChange={setService}
              disabled={save.isPending}
              showLabels
            />
          </div>
        ) : (
          <>
            {/* From what is saved, not from the draft: a note that came or
                went with a pick would move the next row under the pointer. */}
            {saved && !isOn(saved) ? (
              <p className="text-muted-foreground text-sm">
                {SERVICE_NEVER_NOTE}
              </p>
            ) : null}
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
                  disabled={save.isPending}
                  onSet={setTools}
                />
              ),
            )}
            {others.length > 0 ? (
              <section
                aria-label={toolCount === 0 ? "Requests" : "Not listed above"}
              >
                <div className="border-b pb-2">
                  <h3 className="text-sm font-medium">
                    {toolCount === 0 ? "Requests" : "Not listed above"}
                  </h3>
                </div>
                <ul className="divide-y">
                  {others.map(({ level, name, description }) => (
                    <PermissionToolRow
                      key={level}
                      name={name}
                      description={description}
                      value={draft[level]}
                      disabled={save.isPending}
                      onValueChange={(value) =>
                        change({ ...edits, [level]: value })
                      }
                    />
                  ))}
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
            inSheet && "bg-background sticky bottom-0 mt-auto p-4",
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
