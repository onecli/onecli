/**
 * A wait, said one way everywhere: an amber dot that pulses (still, for
 * anyone who asks for reduced motion), then what is awaited ("Waiting for
 * your agent to sign in."). The parent lays the dot and the words in a
 * row, and owns the live region.
 */
export const WaitingForAgent = ({
  children,
}: {
  children: React.ReactNode;
}) => (
  <>
    <span
      aria-hidden="true"
      className="bg-ask size-2 shrink-0 rounded-full motion-safe:animate-pulse"
    />
    <span className="text-muted-foreground">{children}</span>
  </>
);
