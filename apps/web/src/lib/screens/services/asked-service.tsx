import { KeyRound, Plug } from "lucide-react";
import { appById } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import type { AskedService as Asked } from "@/lib/api/v2-signups";
import { AppIcon } from "@/lib/screens/add-service/app-icon";

export interface AskedServiceProps {
  service: Asked;
  /** The catalogue, for an app's name and mark. Undefined: not read (the
   *  person is not signed in yet, or it is on its way). */
  apps: readonly App[] | undefined;
}

/**
 * One thing an agent asked for, as the catalogue names it. An app shows
 * the catalogue's own name and mark, never a name the agent chose. One the
 * catalogue does not list, or not yet, shows as its id. A host shows as
 * that host, so nothing can pass for an app it is not. All of it is text.
 */
export const AskedService = ({ service, apps }: AskedServiceProps) => {
  const app = service.kind === "app" ? appById(apps, service.name) : null;
  if (app)
    return (
      <span className="flex min-w-0 items-center gap-3">
        <AppIcon icon={app.icon} darkIcon={app.darkIcon} />
        <span className="min-w-0 truncate text-sm font-medium">{app.name}</span>
      </span>
    );
  const Mark = service.kind === "host" ? KeyRound : Plug;
  return (
    <span className="flex min-w-0 items-center gap-3">
      <span
        aria-hidden="true"
        className="bg-background text-muted-foreground flex size-8 shrink-0 items-center justify-center border"
      >
        <Mark className="size-4" />
      </span>
      <span className="min-w-0 text-sm wrap-anywhere">
        {service.kind === "host" ? "A key that will be sent to " : "The app "}
        <span className="font-mono text-[13px] font-medium" translate="no">
          {service.name}
        </span>
      </span>
    </span>
  );
};
