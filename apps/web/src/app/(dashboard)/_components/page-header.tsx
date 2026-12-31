import { cn } from "@onecli/ui/lib/utils";
import { PageAbout } from "./page-about";
import type { PageAboutId } from "./page-about-words";

interface PageHeaderProps {
  title: string;
  description?: string;
  /** The page's main action, on the right of the title. */
  action?: React.ReactNode;
  /** `section` draws a section title (an h2) for a page inside a page. */
  as?: "page" | "section";
  /** Which page's note the "?" beside the title opens. */
  about?: PageAboutId;
}

/** A page's title, one line under it, and its main action. */
export const PageHeader = ({
  title,
  description,
  action,
  as = "page",
  about,
}: PageHeaderProps) => {
  const Heading = as === "page" ? "h1" : "h2";
  return (
    // A page title keeps an action button's height (h-8) with or without
    // one, so what is under the header starts at the same place on every
    // page. A title alone sits in the middle of it.
    <div
      className={cn(
        "flex justify-between gap-4",
        as === "page" && "min-h-8",
        description ? "items-start" : "items-center",
      )}
    >
      <div className="min-w-0">
        <div className="flex items-baseline gap-2.5">
          <Heading
            className={
              as === "page"
                ? "text-xl font-semibold tracking-tight"
                : "text-base font-medium"
            }
          >
            {title}
          </Heading>
          {about && <PageAbout id={about} />}
        </div>
        {description && (
          <p className="text-muted-foreground mt-1 text-sm">{description}</p>
        )}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
};
