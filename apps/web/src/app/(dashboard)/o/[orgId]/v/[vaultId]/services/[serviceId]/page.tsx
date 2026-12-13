import type { Metadata } from "next";
import { ServiceScreen } from "./_components/service-screen";

export const metadata: Metadata = { title: "Service" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string; serviceId: string }>;
  searchParams: Promise<{
    reconnect?: string | string[];
    permissions?: string | string[];
  }>;
}

export default async function ServicePage({ params, searchParams }: Props) {
  const { orgId, vaultId, serviceId } = await params;
  // `?reconnect=1`: where a short link's `?reconnect=<service>` lands.
  // `?permissions=1`: where its `?service=<service>` lands, with what
  // agents may do with the service open.
  const { reconnect, permissions } = await searchParams;
  return (
    <ServiceScreen
      orgId={orgId}
      vaultId={vaultId}
      serviceId={serviceId}
      reconnect={reconnect === "1"}
      permissions={permissions === "1"}
    />
  );
}
