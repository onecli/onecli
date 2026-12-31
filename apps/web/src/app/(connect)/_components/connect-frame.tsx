/** The frame of every page of this group: one column on a quiet ground. */
export const ConnectFrame = ({ children }: { children: React.ReactNode }) => (
  <div className="flex min-h-svh items-center justify-center bg-muted/20 p-6">
    {children}
  </div>
);
