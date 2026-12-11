import { Badge } from "@onecli/ui/components/badge";

/**
 * "Shared", beside the name of a service that is the organization's and
 * not the vault's own: why it has no page in the vault, and why the vault
 * cannot rename or delete it.
 */
export const SharedChip = () => (
  <Badge variant="outline" title="Shared with this vault by your organization">
    Shared
  </Badge>
);
