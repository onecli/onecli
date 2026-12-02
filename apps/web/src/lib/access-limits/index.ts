import { dropboxConfig } from "./configs/dropbox";
import { githubAppConfig } from "./configs/github-app";
import { googleDriveConfig } from "./configs/google-drive";

/** The providers whose connections can be limited to some of their
 * resources, by provider id. Data only: the pickers are not in here. */
export const limitConfigs = new Map<string, typeof githubAppConfig>([
  ["github-app", githubAppConfig],
  ["dropbox", dropboxConfig],
  ["google-drive", googleDriveConfig],
]);
