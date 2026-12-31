"use client";

import { useSearchParams } from "next/navigation";
import { getApp } from "@onecli/api/apps/registry";
import { ConnectFlow } from "@/app/(connect)/app-connect/_components/connect-flow";
import { useAwsExternalId } from "@/hooks/use-aws-external-id";
import { AwsTrustPolicyInfo } from "./aws-trust-policy-info";

const app = getApp("aws-role")!;

/**
 * AWS Role connect. Unlike a plain credentials-import app, this screen shows a
 * first step: the two values the user must put in their IAM role's trust
 * policy — our AWS account id and THEIR org's external ID.
 *
 * The external ID is display-only. It reaches the connection server-side (the
 * app's `serverFields`), never as a submitted field, because a customer-chosen
 * external ID would void the confused-deputy protection it exists for. So the
 * form stays usable even while the id is loading or failed to load: the
 * connect call fills it in regardless.
 *
 * The scope comes from the QUERY STRING, and must be threaded explicitly into
 * the read. This page's pathname is `/app-connect/aws-role`, which matches
 * neither `/o/<id>` nor `/org/<id>`, so `apiFetch`'s pathname-derived tenancy
 * headers come out empty, and a signed-in person with no vault and no
 * organization resolves to no tenant at all, which 401s. The popup is opened
 * from a vault's Add service (`?vaultId=`) and from Settings > Shared services
 * (`?orgId=`). Both must work.
 */
const AwsRoleConnectPage = () => {
  const searchParams = useSearchParams();
  const scope = {
    vaultId: searchParams.get("vaultId") ?? undefined,
    orgId: searchParams.get("orgId") ?? undefined,
  };
  // Set for Configure on a role already connected: the form then starts
  // from the role and region it holds, and the save lands on that connection.
  const connectionId = searchParams.get("connectionId") ?? undefined;
  const { data: externalId, isPending, isError } = useAwsExternalId(scope);

  return (
    <ConnectFlow
      app={{
        id: app.id,
        name: app.name,
        icon: app.icon,
        darkIcon: app.darkIcon,
        setupGuideUrl: app.setupGuideUrl,
        connectionType: app.connectionMethod.type,
        fields:
          app.connectionMethod.type === "credentials_import"
            ? app.connectionMethod.fields
            : undefined,
      }}
      hasDefaults={true}
      connectionId={connectionId}
      another={searchParams.get("another") === "1"}
      vaultId={scope.vaultId}
      orgId={scope.orgId}
      sessionId={searchParams.get("session") ?? undefined}
      preContent={
        <AwsTrustPolicyInfo
          externalId={externalId ?? null}
          loading={isPending}
          failed={isError}
        />
      }
    />
  );
};

export default AwsRoleConnectPage;
