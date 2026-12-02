import {
  BookOpen,
  ChartColumn,
  ChevronRight,
  Ellipsis,
  LayoutGrid,
  Lock,
} from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
} from "@onecli/ui/components/sidebar";
import { cn } from "@onecli/ui/lib/utils";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { FORCED } from "./forced-states";
import { GalleryBlock } from "./gallery-block";
import { StateCell } from "./state-cell";

const ROWS = [
  { title: "Overview", icon: LayoutGrid },
  { title: "Vaults", icon: Lock },
  { title: "Usage", icon: ChartColumn },
] as const;

/** What the menu button paints on hover, drawn without a mouse. */
const FORCED_HOVER = "bg-sidebar-accent text-sidebar-accent-foreground";
/** The menu button's own focus ring, drawn without a keyboard. */
const FORCED_FOCUS = "ring-2 ring-sidebar-ring";

interface SampleProps {
  open: boolean;
  /** The row drawn as the current page. */
  active?: string;
  /** Extra classes for the Vaults row: a forced hover or focus. */
  vaultsClassName?: string;
  /** The vaults folded under the Vaults row, and the one that is open. */
  vaults?: readonly string[];
  openVault?: string;
  /** More vaults than the sidebar lists: the list ends with All vaults. */
  more?: boolean;
}

/**
 * A fixed sidebar in a box. `collapsible="none"` keeps it in the flow, so
 * the gallery can draw it twice, light and dark. The folded state uses the
 * icon width the component itself folds to.
 */
const Sample = ({
  open,
  active = "Overview",
  vaultsClassName,
  vaults,
  openVault,
  more = false,
}: SampleProps) => (
  <SidebarProvider
    open={open}
    className="min-h-0 w-auto overflow-hidden rounded-lg border"
  >
    <Sidebar
      collapsible="none"
      className={cn(
        vaults ? (vaults.length > 3 ? "h-[34rem]" : "h-80") : "h-64",
        !open && "w-(--sidebar-width-icon)",
      )}
    >
      <SidebarHeader>
        <span
          className={cn(
            "text-sidebar-accent-foreground flex h-8 items-center px-2 text-sm font-semibold",
            !open && "sr-only",
          )}
        >
          onecli
        </span>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {ROWS.map(({ title, icon: Icon }) => (
                <SidebarMenuItem key={title}>
                  <SidebarMenuButton
                    isActive={title === active}
                    className={cn(
                      !open && "size-8 justify-center p-2",
                      title === "Vaults" && vaultsClassName,
                    )}
                  >
                    <Icon aria-hidden="true" />
                    <span className={cn(!open && "sr-only")}>{title}</span>
                  </SidebarMenuButton>
                  {title === "Vaults" && vaults && open ? (
                    <>
                      <SidebarMenuAction aria-label="Hide your vaults">
                        <ChevronRight
                          aria-hidden="true"
                          className="rotate-90"
                        />
                      </SidebarMenuAction>
                      <SidebarMenuSub>
                        {vaults.map((name) => (
                          <SidebarMenuSubItem key={name}>
                            <SidebarMenuSubButton
                              href="#tokens"
                              isActive={name === openVault}
                            >
                              <VaultTile
                                name={name}
                                personal={name === "Personal"}
                                size="sm"
                              />
                              <span>{name}</span>
                            </SidebarMenuSubButton>
                          </SidebarMenuSubItem>
                        ))}
                        {more ? (
                          <SidebarMenuSubItem>
                            <SidebarMenuSubButton
                              href="#tokens"
                              className="text-muted-foreground"
                            >
                              <span
                                aria-hidden="true"
                                className="flex size-5 shrink-0 items-center justify-center"
                              >
                                <Ellipsis className="size-4" />
                              </span>
                              <span>All vaults</span>
                            </SidebarMenuSubButton>
                          </SidebarMenuSubItem>
                        ) : null}
                      </SidebarMenuSub>
                    </>
                  ) : null}
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              className={cn(!open && "size-8 justify-center p-2")}
            >
              <BookOpen aria-hidden="true" />
              <span className={cn(!open && "sr-only")}>Docs</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  </SidebarProvider>
);

/**
 * The shell's sidebar (design-inventory 1.6). The folded tooltip, the sheet
 * on a small screen and the fold itself need a pointer or a narrow window,
 * so they are in the shell's screenshots, not here.
 */
export const SidebarBlock = () => (
  <GalleryBlock
    name="Sidebar"
    summary="The shell's menu: the current page, hover, focus, and folded to icons."
  >
    <StateCell state="open, Overview is the current page">
      <Sample open />
    </StateCell>
    <StateCell state="row hover">
      <Sample open vaultsClassName={FORCED_HOVER} />
    </StateCell>
    <StateCell state="row focus">
      <Sample open vaultsClassName={FORCED_FOCUS} />
    </StateCell>
    <StateCell state="a vault, an item or an agent: Vaults is current">
      <Sample open active="Vaults" />
    </StateCell>
    <StateCell state="the vaults under Vaults, one of them open">
      <Sample
        open
        active="Vaults"
        vaults={["Engineering", "Staging", "A vault with a long name here"]}
        openVault="Staging"
      />
    </StateCell>
    <StateCell state="more vaults than it lists: the first eight, then All vaults">
      <Sample
        open
        active="Vaults"
        vaults={[
          "Personal",
          "Engineering",
          "Staging",
          "Production",
          "Data",
          "Support",
          "Marketing",
          "Finance",
        ]}
        more
      />
    </StateCell>
    <StateCell state="folded to icons">
      <Sample open={false} />
    </StateCell>
    <StateCell state="folded, row focus">
      <Sample
        open={false}
        vaultsClassName={cn(FORCED_FOCUS, FORCED.hoverText)}
      />
    </StateCell>
  </GalleryBlock>
);
