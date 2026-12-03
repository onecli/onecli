"use client";

import { LayoutGrid, List, Monitor, Moon, Sun } from "lucide-react";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { FORCED } from "./forced-states";
import { GalleryBlock } from "./gallery-block";
import { StateCell } from "./state-cell";

const RUNTIMES = ["Boat", "Docker", "Any Linux"] as const;
const ROLES = ["Member", "Admin"] as const;

// A choice of words is `variant="segmented"`: the default tabs' box, 32px
// with 13px words, the chosen one `bg-muted`. Icon toggles keep the
// generated outline look, joined by `spacing={0}`.

export const ToggleGroupBlock = () => (
  <GalleryBlock
    name="Segmented choice"
    summary="ToggleGroup single, segmented: the tabs' box for a choice. Icons stay outline, spacing 0."
  >
    <StateCell state="default">
      <ToggleGroup
        type="single"
        variant="segmented"
        defaultValue="Docker"
        aria-label="Runs on"
      >
        {RUNTIMES.map((runtime) => (
          <ToggleGroupItem key={runtime} value={runtime}>
            {runtime}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </StateCell>
    <StateCell state="hover and focus">
      <ToggleGroup
        type="single"
        variant="segmented"
        defaultValue="Member"
        aria-label="Role"
      >
        <ToggleGroupItem value="Member">Member</ToggleGroupItem>
        <ToggleGroupItem value="Admin" className={FORCED.hoverSegment}>
          Admin
        </ToggleGroupItem>
        <ToggleGroupItem value="Owner" className={FORCED.focus}>
          Owner
        </ToggleGroupItem>
      </ToggleGroup>
    </StateCell>
    <StateCell state="disabled">
      <ToggleGroup
        type="single"
        variant="segmented"
        defaultValue="Member"
        disabled
        aria-label="Role, locked"
      >
        {ROLES.map((role) => (
          <ToggleGroupItem key={role} value={role}>
            {role}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </StateCell>
    <StateCell state="form field, full width">
      <ToggleGroup
        type="single"
        variant="segmented"
        defaultValue="Admin"
        className="w-full"
        aria-label="New people join as"
      >
        {ROLES.map((role) => (
          <ToggleGroupItem key={role} value={role} className="flex-1">
            {role}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </StateCell>
    <StateCell state="icon toggle, small, with tooltips">
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        spacing={0}
        defaultValue="system"
        aria-label="Theme"
      >
        {[
          { value: "light", label: "Light", Icon: Sun },
          { value: "system", label: "System", Icon: Monitor },
          { value: "dark", label: "Dark", Icon: Moon },
        ].map(({ value, label, Icon }) => (
          <Tooltip key={value}>
            <TooltipTrigger asChild>
              {/* The tooltip trigger overwrites data-state, so the
                  selected fill keys on aria-checked here. */}
              <ToggleGroupItem
                value={value}
                aria-label={label}
                className="aria-checked:bg-accent aria-checked:text-accent-foreground"
              >
                <Icon />
              </ToggleGroupItem>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
          </Tooltip>
        ))}
      </ToggleGroup>
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        spacing={0}
        defaultValue="grid"
        aria-label="View"
      >
        <ToggleGroupItem value="grid" aria-label="Grid">
          <LayoutGrid />
        </ToggleGroupItem>
        <ToggleGroupItem value="list" aria-label="List">
          <List />
        </ToggleGroupItem>
      </ToggleGroup>
    </StateCell>
    <StateCell state="two words">
      <ToggleGroup
        type="single"
        variant="segmented"
        defaultValue="requests"
        aria-label="Chart shows"
      >
        <ToggleGroupItem value="requests">Requests</ToggleGroupItem>
        <ToggleGroupItem value="credits">Credits</ToggleGroupItem>
      </ToggleGroup>
    </StateCell>
  </GalleryBlock>
);
