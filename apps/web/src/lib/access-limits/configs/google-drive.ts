import { Folder } from "lucide-react";
import type { AccessLimitConfig } from "../types";

export const googleDriveConfig: AccessLimitConfig = {
  // Folders are browsed live in the policy dialog (Drive has no connect-time
  // folder list), so an access limit is always available for a connected
  // Google Drive account.
  isSupported: () => true,
  getSelectedItems: (policy) => (policy.driveFolders as string[]) ?? [],
  itemLabel: { singular: "folder", plural: "folders" },
  Icon: Folder,
};
