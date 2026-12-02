import { Skeleton } from "@onecli/ui/components/skeleton";
import { GalleryBlock } from "./gallery-block";
import { RequestsChart } from "./requests-chart";
import { StateCell } from "./state-cell";

export const ChartBlock = () => (
  <GalleryBlock
    name="Chart"
    summary="Registry chart on recharts: stacked bars, allow, ask and destructive colours."
  >
    <StateCell state="default (hover a bar for the value)" wide stack>
      <RequestsChart />
    </StateCell>
    <StateCell state="empty: no requests yet" wide stack>
      <div className="relative">
        <RequestsChart empty />
        <p className="text-muted-foreground absolute inset-0 flex items-center justify-center text-sm">
          No requests yet
        </p>
      </div>
    </StateCell>
    <StateCell state="loading" wide stack>
      <div className="flex h-52 items-end gap-6 px-6 pb-8" aria-busy>
        {[60, 85, 70, 95].map((height) => (
          <Skeleton
            key={height}
            className="flex-1 rounded-b-none"
            style={{ height: `${height}%` }}
          />
        ))}
      </div>
    </StateCell>
  </GalleryBlock>
);
