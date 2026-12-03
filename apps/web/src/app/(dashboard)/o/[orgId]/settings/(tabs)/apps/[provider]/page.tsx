import type { Metadata } from "next";
import { OrgAppPageBody } from "./_components/org-app-page-body";

export const metadata: Metadata = { title: "App" };

interface Props {
  params: Promise<{ orgId: string; provider: string }>;
}

export default async function OrgAppPage({ params }: Props) {
  const { orgId, provider } = await params;
  return <OrgAppPageBody orgId={orgId} provider={provider} />;
}
