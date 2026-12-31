import {
  Activity,
  BookOpen,
  Bot,
  ChartColumn,
  KeyRound,
  LayoutGrid,
  type LucideIcon,
} from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "@onecli/ui/components/sidebar";
import { cn } from "@onecli/ui/lib/utils";

interface Row {
  title: string;
  icon: LucideIcon;
}

/** The open vault's four pages. */
const VAULT_ROWS: readonly Row[] = [
  { title: "Overview", icon: LayoutGrid },
  { title: "Agent sessions", icon: Bot },
  { title: "Services", icon: KeyRound },
  { title: "Activity", icon: Activity },
];

/** The organization's rows, under their label. */
const ORG_ROWS: readonly Row[] = [{ title: "Usage", icon: ChartColumn }];

export interface SidebarSampleProps {
  open: boolean;
  /** The row drawn as the current page. */
  active?: string;
  /** Extra classes for the Services row: a forced hover or focus. */
  rowClassName?: string;
}

/**
 * A fixed sidebar in a box. `collapsible="none"` keeps it in the flow, so
 * the gallery can draw it twice, light and dark. The folded state uses the
 * icon width the component itself folds to.
 */
export const SidebarSample = ({
  open,
  active = "Overview",
  rowClassName,
}: SidebarSampleProps) => {
  const rows = (list: readonly Row[]) => (
    <SidebarMenu>
      {list.map(({ title, icon: Icon }) => (
        <SidebarMenuItem key={title}>
          <SidebarMenuButton
            isActive={title === active}
            className={cn(
              !open && "size-8 justify-center p-2",
              title === "Services" && rowClassName,
            )}
          >
            <Icon aria-hidden="true" />
            <span className={cn(!open && "sr-only")}>{title}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ))}
    </SidebarMenu>
  );
  return (
    <SidebarProvider
      open={open}
      className="min-h-0 w-auto overflow-hidden rounded-lg border"
    >
      <Sidebar
        collapsible="none"
        className={cn("h-96", !open && "w-(--sidebar-width-icon)")}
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
            <SidebarGroupContent>{rows(VAULT_ROWS)}</SidebarGroupContent>
          </SidebarGroup>
          <SidebarGroup>
            <SidebarGroupLabel
              className={cn("text-muted-foreground", !open && "sr-only")}
            >
              Organization
            </SidebarGroupLabel>
            <SidebarGroupContent>{rows(ORG_ROWS)}</SidebarGroupContent>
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
};
