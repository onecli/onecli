import { TooltipProvider } from "@onecli/ui/components/tooltip";
import { BadgeBlock } from "./badge-block";
import { ButtonBlock } from "./button-block";
import { ChartBlock } from "./chart-block";
import { FeedbackBlock } from "./feedback-block";
import { GalleryThemeSwitch } from "./gallery-theme-switch";
import { InputBlock } from "./input-block";
import { MoveBlock } from "./move-block";
import { NavigationBlock } from "./navigation-block";
import { PermissionBlock } from "./permission-block";
import { SidebarBlock } from "./sidebar-block";
import { TabsBlock } from "./tabs-block";
import { TokenSection } from "./token-section";
import { ToggleGroupBlock } from "./toggle-group-block";

/** The sections in page order, for the contents line. Ids match each
 *  block's `name`, lowercased and dashed. */
export const GALLERY_SECTIONS = [
  { id: "tokens", name: "Tokens" },
  { id: "button", name: "Button" },
  { id: "tabs", name: "Tabs" },
  { id: "segmented-choice", name: "Segmented choice" },
  { id: "input", name: "Input" },
  { id: "badge", name: "Badge" },
  { id: "what-agents-may-do", name: "What agents may do" },
  { id: "move-dialog", name: "Move dialog" },
  { id: "alert-empty-and-skeleton", name: "Alert, Empty and Skeleton" },
  {
    id: "breadcrumb-pagination-and-kbd",
    name: "Breadcrumb, Pagination and Kbd",
  },
  { id: "chart", name: "Chart" },
  { id: "sidebar", name: "Sidebar" },
] as const;

/**
 * The design gallery: every token and every v3 component in each
 * of its states, light and dark side by side, on fixed sample data. It is
 * what gets signed off before any screen is built.
 */
export const DesignGallery = () => (
  <TooltipProvider>
    <div className="mx-auto w-full max-w-[1400px] space-y-12 px-6 py-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <p className="text-brand-ink text-xs font-medium tracking-wide uppercase">
            Design system
          </p>
          <h1 className="text-2xl font-semibold">Design gallery</h1>
          <p className="text-muted-foreground max-w-2xl">
            Tokens and components for sign-off. Every block shows each state in
            light and in dark. Hover and focus are drawn, not waited for. Sample
            data only.
          </p>
        </div>
        <GalleryThemeSwitch />
      </header>

      <nav aria-label="Gallery sections" className="flex flex-wrap gap-1.5">
        {GALLERY_SECTIONS.map((section) => (
          <a
            key={section.id}
            href={`#${section.id}`}
            className="text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring rounded-md border px-2.5 py-1 text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none"
          >
            {section.name}
          </a>
        ))}
      </nav>

      <TokenSection />
      <ButtonBlock />
      <TabsBlock />
      <ToggleGroupBlock />
      <InputBlock />
      <BadgeBlock />
      <PermissionBlock />
      <MoveBlock />
      <FeedbackBlock />
      <NavigationBlock />
      <ChartBlock />
      <SidebarBlock />
    </div>
  </TooltipProvider>
);
