import { Plus } from "lucide-react";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { SettingsTabSkeleton } from "@/lib/screens/settings/settings-tab-skeleton";
import { KEYS_LINE, NEW_KEY } from "./keys-screen-words";
import { KeysTableSkeleton } from "./keys-table-skeleton";

/** Settings > API keys while it loads: its line, New key, and the keys
 *  table's own wait. */
export const KeysScreenSkeleton = () => (
  <SettingsTabSkeleton
    label="Loading API keys"
    line={KEYS_LINE}
    action={<ButtonSkeleton label={NEW_KEY} icon={Plus} />}
  >
    <KeysTableSkeleton />
  </SettingsTabSkeleton>
);
