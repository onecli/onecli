/** A connect page's wait: one quiet spinner, with words for a screen
 *  reader. The same picture as the connect layout's sign-in wait. */
export const ConnectPending = ({ label }: { label: string }) => (
  <div role="status" aria-busy="true" className="flex justify-center">
    <span className="sr-only">{label}</span>
    <div className="size-6 animate-spin rounded-full border-2 border-muted-foreground/20 border-t-muted-foreground/60" />
  </div>
);
