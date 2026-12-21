import { KeyRound, X } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import { appById } from "@/hooks/use-apps";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import type { App } from "@/lib/api/v2-apps";
import { AppMark } from "@/lib/components/app-mark";
import { serviceMark } from "@/lib/screens/services/service-tile";

/** A service as a chip needs it: one ticked in a picker, or one a started
 *  session lists. */
export type ChipService = Pick<
  AgentSession["services"][number],
  "id" | "kind" | "app" | "name"
>;

export interface ServiceChipProps {
  service: ChipService;
  /** The catalogue, for an app's mark and name. */
  apps: readonly App[] | undefined;
  /** Given: the chip ends in an x that takes the service out. */
  onRemove?: () => void;
  className?: string;
}

/** A service a session gets, small: its mark and the word a person picks
 *  it by ("GitHub", "Test key"). */
export const ServiceChip = ({
  service,
  apps,
  onRemove,
  className,
}: ServiceChipProps) => {
  const app = service.kind === "app" ? appById(apps, service.app) : null;
  const mark = serviceMark(service, app);
  // As the picker titles it: the app's name, else the service's.
  const name = app?.name ?? service.name;
  return (
    <span
      className={cn(
        "bg-muted inline-flex h-6 max-w-48 items-center gap-1.5 px-2 text-xs font-medium",
        onRemove && "pr-0.5",
        className,
      )}
    >
      {mark ? (
        <AppMark icon={mark.icon} darkIcon={mark.darkIcon} size={14} />
      ) : (
        <KeyRound aria-hidden="true" className="text-brand-ink size-3" />
      )}
      <span className="truncate">{name}</span>
      {onRemove ? (
        // 24px square: the least a target needs (WCAG 2.5.8).
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`Remove ${name}`}
          className="text-muted-foreground -ml-0.5 shrink-0"
          onClick={onRemove}
        >
          <X aria-hidden="true" className="size-3.5" />
        </Button>
      ) : null}
    </span>
  );
};
