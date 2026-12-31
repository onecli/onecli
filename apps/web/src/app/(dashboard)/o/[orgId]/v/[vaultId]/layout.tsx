import { ReconnectNotice } from "@/lib/screens/services/reconnect-notice";
import { RememberVault } from "./_components/remember-vault";

interface Props {
  children: React.ReactNode;
  params: Promise<{ orgId: string; vaultId: string }>;
}

/**
 * The pages of one vault: Overview, Agent sessions, Services and Activity.
 * No read here: each page asks `/v2` through its own hooks. The vault on
 * screen is remembered, so the organization opens on it next time. An app
 * that must be signed in to again is said over every one of them.
 */
export default async function VaultLayout({ children, params }: Props) {
  const { orgId, vaultId } = await params;
  return (
    <>
      <RememberVault orgId={orgId} vaultId={vaultId} />
      <ReconnectNotice orgId={orgId} vaultId={vaultId} />
      {children}
    </>
  );
}
