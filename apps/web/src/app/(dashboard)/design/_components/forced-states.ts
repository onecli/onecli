/**
 * Classes that draw a state a mouse or keyboard would cause, so the gallery
 * shows it without either. Each mirrors what the component itself applies
 * on hover or focus.
 */
export const FORCED = {
  /** Button outline, ghost and secondary hover; toggle hover. */
  hoverAccent: "bg-accent text-foreground",
  /** Button brand hover. */
  hoverBrand: "bg-brand/90",
  /** Button destructive hover. */
  hoverDestructive: "bg-destructive-fill/90",
  /** Input hover. */
  hoverInput: "border-foreground/20",
  /** Tabs trigger hover. */
  hoverText: "text-foreground",
  /** Tabs and segmented choice hover: half the chosen one's fill. */
  hoverSegment: "bg-muted/50",
  /** The focus ring every control shares. */
  focus: "ring-[3px] ring-ring/30 outline-none",
  /** Tabs and the joined toggles: the 2px ring. */
  focusTight: "ring-2 ring-ring outline-none",
  /** A tab in its box: the 2px ring drawn inside, the box clips. */
  focusInset: "ring-2 ring-ring ring-inset outline-none",
  /** Input focus. */
  focusInput: "border-ring ring-[3px] ring-ring/30 outline-none",
} as const;
