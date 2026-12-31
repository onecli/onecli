import type { Metadata } from "next";
import { getApp } from "@onecli/api/apps/registry";
import { OrgAppPageBody } from "./_components/org-app-page-body";

interface Props {
  params: Promise<{ orgId: string; provider: string }>;
}

/** By the catalogue's name for the app, never the address's word. */
export const generateMetadata = async ({
  params,
}: Pick<Props, "params">): Promise<Metadata> => {
  const app = getApp((await params).provider);
  return { title: `${app?.name ?? "App"} settings` };
};

export default async function OrgAppPage({ params }: Props) {
  const { orgId, provider } = await params;
  return <OrgAppPageBody orgId={orgId} provider={provider} />;
}
