/** Which account a connect page is about, drawn the same on each. A block,
 *  so its line is as tall as `AccountLineSkeleton` wherever it stands. */
export const AccountName = ({ children }: { children: string }) => (
  <span
    translate="no"
    className="text-foreground block text-sm font-medium wrap-anywhere"
  >
    {children}
  </span>
);
