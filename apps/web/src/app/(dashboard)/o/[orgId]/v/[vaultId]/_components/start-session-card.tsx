export interface StartSessionCardProps {
  /** New agent session. The page owns the dialog it opens: this card
   *  goes the moment a session is active, and the token screen must not go
   *  with it. */
  action: React.ReactNode;
}

/**
 * The Overview's first block while no agent session is active on the vault:
 * what a session is, New agent session, and the one line for a person's
 * own device, which needs no token.
 */
export const StartSessionCard = ({ action }: StartSessionCardProps) => (
  <section
    aria-labelledby="start-session-card"
    className="bg-card flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between"
  >
    <div className="flex min-w-0 flex-col gap-1">
      <h2 id="start-session-card" className="text-sm font-medium">
        No agent session is active on this vault
      </h2>
      <p className="text-muted-foreground text-sm">
        A session gives an agent the services you tick, until the time you
        choose. On your own device, run{" "}
        <code className="text-foreground font-mono text-xs" translate="no">
          onecli run -- claude
        </code>
        .
      </p>
    </div>
    <div className="shrink-0">{action}</div>
  </section>
);
