import { Badge } from "@onecli/ui/components/badge";

/** A request's HTTP method in a place of its own (the full log's Method
 *  column, a request's details): an outlined mono badge. Inside a line of
 *  text it is a `MethodWord`. */
export const MethodBadge = ({ method }: { method: string }) => (
  <Badge
    variant="outline"
    className="font-mono text-xs font-semibold"
    translate="no"
  >
    {method}
  </Badge>
);
