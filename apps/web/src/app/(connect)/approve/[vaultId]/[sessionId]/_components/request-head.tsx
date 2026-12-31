import type { V2Approval } from "@/lib/api/v2-approvals";
import type { ProviderWords } from "@/lib/screens/activity/activity-words";
import { RequestTile } from "@/lib/screens/activity/request-tile";
import { TimeLeft } from "@/lib/screens/activity/time-left";
import { readsAsTime } from "@/lib/screens/activity/time-left-words";
import { CardPart } from "./card-part";

export interface RequestHeadProps {
  /** What it does: "Create issue". */
  action: string;
  /** Where it goes. Null: the app, or the bare host, says it. */
  where: string | null;
  /** The app it goes to. Null while the catalogue is read. */
  provider: ProviderWords | null;
  approval: Pick<V2Approval, "expiresAt" | "createdAt">;
}

/**
 * The top of the card: the app's mark, what the request does, where, and
 * how long is left. It is the whole question on two lines. Both wrap and
 * neither is cut.
 */
export const RequestHead = ({
  action,
  where,
  provider,
  approval: { expiresAt, createdAt },
}: RequestHeadProps) => (
  <CardPart className="flex min-w-0 items-start gap-3 border-b">
    <RequestTile provider={provider} size="lg" />
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <h2 className="min-w-0 text-lg leading-6 font-semibold tracking-tight wrap-anywhere">
          {action}
        </h2>
        {readsAsTime(expiresAt) ? (
          <p className="flex shrink-0 items-center gap-2 font-medium max-sm:text-xs">
            <span className="bg-ask size-2 rounded-none" aria-hidden="true" />
            <TimeLeft expiresAt={expiresAt} createdAt={createdAt} />
          </p>
        ) : null}
      </div>
      <p translate="no" className="text-muted-foreground min-h-5 wrap-anywhere">
        {where ?? provider?.name}
      </p>
    </div>
  </CardPart>
);
