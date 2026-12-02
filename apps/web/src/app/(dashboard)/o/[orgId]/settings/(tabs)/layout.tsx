import { PageHeader } from "@dashboard/page-header";
import { SettingsTabs } from "@/lib/screens/settings/settings-tabs";

interface Props {
  children: React.ReactNode;
  params: Promise<{ orgId: string }>;
}

/**
 * Every page of Settings: the title, the tab bar (General, Groups, ...),
 * and the page under it. The tab names the page, so a page draws no title
 * of its own, only its line and its main action.
 */
export default async function SettingsLayout({ children, params }: Props) {
  const { orgId } = await params;
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Settings" />
      <SettingsTabs orgId={orgId} />
      {children}
    </div>
  );
}
