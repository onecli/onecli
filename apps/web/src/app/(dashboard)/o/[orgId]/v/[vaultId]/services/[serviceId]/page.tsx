import { redirect } from "next/navigation";
import { servicePath } from "@/lib/navigation";

interface Props {
  params: Promise<{ orgId: string; vaultId: string; serviceId: string }>;
  searchParams: Promise<{
    reconnect?: string | string[];
    permissions?: string | string[];
  }>;
}

/**
 * A service has no page of its own: it opens in a panel over its vault's
 * Services. An old link to one lands there, on the tab it asked for
 * (`?permissions=1`) or with its Reconnect dialog up (`?reconnect=1`).
 */
export default async function ServicePage({ params, searchParams }: Props) {
  const { orgId, vaultId, serviceId } = await params;
  const { reconnect, permissions } = await searchParams;
  redirect(
    servicePath(orgId, vaultId, serviceId, {
      tab: permissions === "1" ? "permissions" : "details",
      reconnect: reconnect === "1",
    }),
  );
}
