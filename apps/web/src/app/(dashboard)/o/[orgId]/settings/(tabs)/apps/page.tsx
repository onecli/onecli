import type { Metadata } from "next";
import { OrgAppsPageBody } from "./_components/org-apps-page-body";

export const metadata: Metadata = { title: "Apps" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function OrgAppsPage({ params }: Props) {
  const { orgId } = await params;
  return <OrgAppsPageBody orgId={orgId} />;
}
