import { SquareArrowOutUpRight } from "lucide-react";

export interface OutsideLinkProps {
  href: string;
  children: React.ReactNode;
  /** Runs as the tab opens, after the browser took the click. */
  onClick?: () => void;
}

/** A link that leaves the dashboard, in a new tab, with the mark that says so. */
export const OutsideLink = ({ href, children, onClick }: OutsideLinkProps) => (
  <a
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    onClick={onClick}
    className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex items-center gap-1 rounded-sm text-sm outline-none focus-visible:ring-2"
  >
    {children}
    <SquareArrowOutUpRight className="size-[13px]" aria-hidden="true" />
    <span className="sr-only"> (opens in a new tab)</span>
  </a>
);
