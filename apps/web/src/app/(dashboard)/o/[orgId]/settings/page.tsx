import { redirect } from "next/navigation";
import { screenPath } from "@/lib/navigation";

interface Props {
  params: Promise<{ orgId: string }>;
}

/** `/settings` is the first tab. */
export default async function SettingsPage({ params }: Props) {
  const { orgId } = await params;
  redirect(screenPath(orgId, "settings/general"));
}
