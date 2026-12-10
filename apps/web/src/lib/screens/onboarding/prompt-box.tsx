/** The bar's words where the box stands with no heading of its own. */
export const PROMPT_BOX_LABEL = "Use this prompt";

export interface PromptBoxProps {
  /** The bar's words. Unset: "Prompt". */
  label?: string;
  /** The copy button, or its placeholder. */
  action: React.ReactNode;
  /** The prompt, or its placeholder lines. */
  children: React.ReactNode;
}

/** The connect prompt's box: its label and copy button on a bar, the
 *  prompt under it. The prompt and its placeholder share it, so the box
 *  keeps its size when the prompt fills in. */
export const PromptBox = ({
  label = "Prompt",
  action,
  children,
}: PromptBoxProps) => (
  <div className="bg-muted overflow-hidden rounded-lg border">
    <div className="bg-card flex items-center justify-between gap-3 border-b py-1.5 pr-1.5 pl-3">
      <p className="text-muted-foreground text-xs">{label}</p>
      {action}
    </div>
    <div className="px-3 py-3 text-[13px] leading-relaxed">{children}</div>
  </div>
);
