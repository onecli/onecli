"use client";

import { useId } from "react";
import { Switch } from "@onecli/ui/components/switch";
import type { OrgMcpApp } from "@/lib/api/v2-mcp";
import { OTHER_APPS_LINE } from "./mcp-app-words";

export interface OrgMcpAppRowProps {
  app: OrgMcpApp;
  /** The switch cannot be moved: the person is not an admin, or a change
   *  is on its way. */
  disabled: boolean;
  onAllowedChange: (allowed: boolean) => void;
}

/**
 * One chat app and its switch: whether it may connect to the
 * organization's vaults. Other apps says what it lets in, under its name.
 */
export const OrgMcpAppRow = ({
  app,
  disabled,
  onAllowedChange,
}: OrgMcpAppRowProps) => {
  const nameId = useId();
  const noteId = useId();
  const other = app.id === "other";
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="min-w-0 flex-1">
        <span id={nameId} className="block text-sm font-medium">
          {app.name}
        </span>
        {other ? (
          <span
            id={noteId}
            className="text-muted-foreground block text-xs text-pretty"
          >
            {OTHER_APPS_LINE}
          </span>
        ) : null}
      </span>
      <Switch
        checked={app.allowed}
        disabled={disabled}
        aria-labelledby={nameId}
        aria-describedby={other ? noteId : undefined}
        onCheckedChange={onAllowedChange}
      />
    </li>
  );
};
