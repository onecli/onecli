import type { LucideIcon } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import { PageTitle } from "./page-title";

export interface PageNoticeProps {
  icon: LucideIcon;
  /** `done`: the green mark of something that went through. Unset: the
   *  quiet grey one. */
  tone?: "done" | "quiet";
  title: string;
  /** One or two sentences under the title. */
  words: React.ReactNode;
  /** Under the words: a quiet line, a button. */
  children?: React.ReactNode;
}

/**
 * A page with one thing to say and no form: a mark, the page's heading, a
 * sentence or two, and the way on. The pages a link from an agent opens
 * end this way (approve, claim). The mark settles in, so a
 * page that turns into this after a click reads as an answer. The words
 * are a status, so a screen reader says them too, and they wrap anywhere,
 * so a long name in them never widens the page.
 */
export const PageNotice = ({
  icon: Icon,
  tone = "quiet",
  title,
  words,
  children,
}: PageNoticeProps) => (
  <div className="flex min-w-0 flex-col items-center gap-4 text-center">
    <span
      aria-hidden="true"
      className={cn(
        "flex size-14 items-center justify-center motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-90 motion-safe:duration-300 motion-safe:ease-out",
        tone === "done" ? "bg-brand/10" : "bg-muted",
      )}
    >
      <Icon
        className={cn(
          "size-7",
          tone === "done" ? "text-brand" : "text-muted-foreground",
        )}
        strokeWidth={2.5}
      />
    </span>
    <PageTitle>{title}</PageTitle>
    <p
      role="status"
      className="text-muted-foreground max-w-sm text-sm text-balance wrap-anywhere"
    >
      {words}
    </p>
    {children}
  </div>
);
