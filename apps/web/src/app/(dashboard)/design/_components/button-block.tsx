import { Plus, Trash2 } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { FORCED } from "./forced-states";
import { GalleryBlock } from "./gallery-block";
import { StateCell } from "./state-cell";

export const ButtonBlock = () => (
  <GalleryBlock
    name="Button"
    summary="Primary (brand), secondary (outline), ghost, destructive and link."
  >
    <StateCell state="default">
      <Button variant="brand">
        <Plus />
        Add service
      </Button>
      <Button variant="outline">Manage access</Button>
      <Button variant="ghost">Back</Button>
    </StateCell>
    <StateCell state="hover">
      <Button variant="brand" className={FORCED.hoverBrand}>
        <Plus />
        Add service
      </Button>
      <Button variant="outline" className={FORCED.hoverAccent}>
        Manage access
      </Button>
      <Button variant="ghost" className={FORCED.hoverAccent}>
        Back
      </Button>
    </StateCell>
    <StateCell state="focus">
      <Button variant="brand" className={FORCED.focus}>
        <Plus />
        Add service
      </Button>
      <Button variant="outline" className={FORCED.focus}>
        Manage access
      </Button>
    </StateCell>
    <StateCell state="disabled">
      <Button variant="brand" disabled>
        <Plus />
        Add service
      </Button>
      <Button variant="outline" disabled>
        Manage access
      </Button>
    </StateCell>
    <StateCell state="loading">
      <Button variant="brand" loading>
        Creating...
      </Button>
      <Button variant="outline" loading>
        Moving...
      </Button>
    </StateCell>
    <StateCell state="destructive">
      <Button variant="destructive">Delete vault</Button>
      <Button variant="destructive" className={FORCED.hoverDestructive}>
        Hover
      </Button>
    </StateCell>
    <StateCell state="destructive, loading and disabled">
      <Button variant="destructive" loading>
        Deleting...
      </Button>
      <Button variant="destructive" disabled>
        Delete vault
      </Button>
    </StateCell>
    <StateCell state="text destructive">
      <Button variant="ghost" className="text-destructive-foreground">
        <Trash2 />
        Delete
      </Button>
      <Button variant="ghost" className="text-destructive-foreground" disabled>
        Disconnect
      </Button>
    </StateCell>
    <StateCell state="disabled with reason">
      <Tooltip>
        <TooltipTrigger asChild>
          {/* A disabled button gets no pointer events: the span takes the
              hover and the focus for the tooltip. */}
          <span tabIndex={0} className="rounded-md">
            <Button variant="outline" disabled>
              Manage access
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent>Your private vault is yours alone</TooltipContent>
      </Tooltip>
    </StateCell>
    <StateCell state="link and icon">
      <Button variant="link">View usage</Button>
      <Button variant="ghost" size="icon-sm" aria-label="Close">
        <Plus className="rotate-45" />
      </Button>
    </StateCell>
  </GalleryBlock>
);
