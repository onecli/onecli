import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import type { OrgAppSummary } from "@/lib/api/v2-org-apps";
import { orgAppPath } from "@/lib/navigation";
import { AppIcon } from "@/lib/screens/add-service/app-icon";
import { appClient, clientWords } from "./org-app-words";

export interface OrgAppRowProps {
  orgId: string;
  app: OrgAppSummary;
}

/**
 * One app of the list: its name, the group it shares an OAuth app with,
 * and whose OAuth app its sign-ins use, in words. A link to its page.
 */
export const OrgAppRow = ({ orgId, app }: OrgAppRowProps) => {
  const client = appClient(app);
  return (
    <li>
      <Link
        href={orgAppPath(orgId, app.provider)}
        className="hover:bg-accent focus-visible:ring-ring flex items-center gap-3 px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <AppIcon icon={app.icon} darkIcon={app.darkIcon} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{app.name}</span>
          {app.group ? (
            <span className="text-muted-foreground block text-xs text-pretty break-words">
              Shares one OAuth app with the other {app.group.name} apps
            </span>
          ) : null}
        </span>
        <Badge
          variant={
            client === "own"
              ? "secondary"
              : client === "server"
                ? "outline"
                : "ask"
          }
        >
          {clientWords(client)}
        </Badge>
        <ChevronRight
          aria-hidden="true"
          className="text-muted-foreground size-4 shrink-0"
        />
      </Link>
    </li>
  );
};
