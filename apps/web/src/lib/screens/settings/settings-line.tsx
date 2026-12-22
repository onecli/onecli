export interface SettingsLineProps {
  /** One line: what the page is for. */
  children: React.ReactNode;
  /** The page's main action: right aligned, on the line's row, and on its
   *  own row under the line on a phone. */
  action?: React.ReactNode;
}

/**
 * The top of a Settings page under the tab bar: the page's line in muted
 * text, its main action beside it. The tab names the page, so no title.
 * On a phone the action sits under the line: beside it, the line wrapped
 * to five short rows.
 */
export const SettingsLine = ({ children, action }: SettingsLineProps) => (
  <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between sm:gap-4">
    <p className="text-muted-foreground min-w-0 text-sm">{children}</p>
    {action && <div className="shrink-0 self-end sm:self-auto">{action}</div>}
  </div>
);
