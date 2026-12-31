import { cn } from "@onecli/ui/lib/utils";
import { FORCED } from "./forced-states";
import { GalleryBlock } from "./gallery-block";
import { SidebarSample } from "./sidebar-sample";
import { StateCell } from "./state-cell";

/** What the menu button paints on hover, drawn without a mouse. */
const FORCED_HOVER = "bg-sidebar-accent text-sidebar-accent-foreground";
/** The menu button's own focus ring, drawn without a keyboard. */
const FORCED_FOCUS = "ring-2 ring-sidebar-ring";

/**
 * The shell's sidebar (design-inventory 1.6): one menu, the open vault's
 * four pages and then the organization's. The folded tooltip, the sheet on
 * a small screen and the fold itself need a pointer or a narrow window, so
 * they are in the shell's screenshots, not here.
 */
export const SidebarBlock = () => (
  <GalleryBlock
    name="Sidebar"
    summary="The shell's one menu: the current page, hover, focus, and folded to icons."
  >
    <StateCell state="open, Overview is the current page">
      <SidebarSample open />
    </StateCell>
    <StateCell state="row hover">
      <SidebarSample open rowClassName={FORCED_HOVER} />
    </StateCell>
    <StateCell state="row focus">
      <SidebarSample open rowClassName={FORCED_FOCUS} />
    </StateCell>
    <StateCell state="a service's panel: Services is current">
      <SidebarSample open active="Services" />
    </StateCell>
    <StateCell state="an organization page: Usage is current, no vault row lit">
      <SidebarSample open active="Usage" />
    </StateCell>
    <StateCell state="folded to icons">
      <SidebarSample open={false} />
    </StateCell>
    <StateCell state="folded, row focus">
      <SidebarSample
        open={false}
        rowClassName={cn(FORCED_FOCUS, FORCED.hoverText)}
      />
    </StateCell>
  </GalleryBlock>
);
