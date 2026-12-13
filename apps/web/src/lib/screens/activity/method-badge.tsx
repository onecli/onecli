import { Badge } from "@onecli/ui/components/badge";

/** A request's HTTP method, as the log draws it: an outlined mono badge. */
export const MethodBadge = ({ method }: { method: string }) => (
  <Badge
    variant="outline"
    className="font-mono text-xs font-semibold"
    translate="no"
  >
    {method}
  </Badge>
);
