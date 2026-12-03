import { cn } from "@onecli/ui/lib/utils";

export interface GalleryBlockProps extends React.ComponentProps<"section"> {
  /** The component's name, as the review refers to it. */
  name: string;
  /** One line: what the component is for. */
  summary: string;
}

/**
 * One component, drawn twice: in the page's theme and inside a `.dark`
 * wrapper, which the theme's `dark` variant and `.dark` tokens pick up with
 * no provider. The children are the state cells.
 */
export const GalleryBlock = ({
  name,
  summary,
  children,
  className,
  ...props
}: GalleryBlockProps) => {
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      data-gallery-block={id}
      className={cn("scroll-mt-6 space-y-3", className)}
      {...props}
    >
      <header className="flex items-baseline gap-3">
        <h2 id={`${id}-title`} className="text-base font-semibold">
          {name}
        </h2>
        <p className="text-muted-foreground text-sm">{summary}</p>
      </header>
      <div className="grid gap-3 xl:grid-cols-2">
        <div className="bg-background text-foreground rounded-lg border p-4">
          <p className="text-faint-foreground mb-3 text-xs font-medium tracking-wide uppercase">
            Light
          </p>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-4">
            {children}
          </div>
        </div>
        <div className="dark bg-background text-foreground rounded-lg border p-4">
          <p className="text-faint-foreground mb-3 text-xs font-medium tracking-wide uppercase">
            Dark
          </p>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-4">
            {children}
          </div>
        </div>
      </div>
    </section>
  );
};
