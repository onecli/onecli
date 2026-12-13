export interface SettingsLineProps {
  /** One line: what the page is for. */
  children: React.ReactNode;
  /** The page's main action, right aligned on the same row. */
  action?: React.ReactNode;
}

/**
 * The top of a Settings page under the tab bar: the page's line in muted
 * text, its main action beside it. The tab names the page, so no title.
 */
export const SettingsLine = ({ children, action }: SettingsLineProps) => (
  <div className="flex items-start justify-between gap-4">
    <p className="text-muted-foreground min-w-0 text-sm">{children}</p>
    {action && <div className="shrink-0">{action}</div>}
  </div>
);
