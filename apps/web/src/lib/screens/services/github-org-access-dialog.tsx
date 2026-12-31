"use client";

import { Check, Copy, ExternalLink } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import {
  GITHUB_AUTHORIZED_APPS_URL,
  githubOrgAdminMessage,
  githubOrgSsoUrl,
} from "@onecli/api/lib/github-org-access";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";

export interface GitHubOrgAccessDialogProps {
  /** The GitHub organization that refused the connection. Null: closed. */
  org: string | null;
  onClose: () => void;
}

/**
 * What to do when a GitHub organization refused the vault's GitHub
 * connection. The gateway's refusal sends the person here by a link that
 * names the organization (`?add=github&org_access=<org>`), and tells the
 * agent not to retry. The link does not say which of GitHub's two reasons
 * it was, so both are here, each with its own steps. The organization's
 * name is drawn as text and placed in a GitHub address only after its
 * shape was checked.
 */
export const GitHubOrgAccessDialog = ({
  org,
  onClose,
}: GitHubOrgAccessDialogProps) => {
  const message = useCopyToClipboard();
  return (
    <Dialog open={org !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>GitHub: {org} has not let OneCLI in</DialogTitle>
          <DialogDescription>
            GitHub refused a call to {org}. Trying again will not help. Do the
            steps that fit {org}, then tell your agent to go on.
          </DialogDescription>
        </DialogHeader>
        {org === null ? null : (
          <div className="flex min-w-0 flex-col gap-5 text-sm">
            <section
              aria-labelledby="github-org-approval"
              className="flex flex-col gap-2"
            >
              <h3 id="github-org-approval" className="font-medium">
                If {org} must approve apps
              </h3>
              <ol className="text-muted-foreground list-decimal space-y-1 pl-5">
                <li>
                  Open your authorized apps on GitHub, open OneCLI, and press
                  Request access beside {org}.
                </li>
                <li>Send an owner of {org} the message below.</li>
              </ol>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline" size="sm">
                  <a
                    href={GITHUB_AUTHORIZED_APPS_URL}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <ExternalLink aria-hidden="true" />
                    Open authorized apps
                  </a>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void message.copy(githubOrgAdminMessage(org))}
                >
                  {message.copied ? (
                    <Check aria-hidden="true" />
                  ) : (
                    <Copy aria-hidden="true" />
                  )}
                  {message.copied
                    ? "Message copied"
                    : "Copy the message for an owner"}
                </Button>
              </div>
            </section>
            <section
              aria-labelledby="github-org-sso"
              className="flex flex-col gap-2"
            >
              <h3 id="github-org-sso" className="font-medium">
                If {org} uses single sign-on
              </h3>
              <ol className="text-muted-foreground list-decimal space-y-1 pl-5">
                <li>Sign in to {org} with single sign-on.</li>
                <li>
                  Then reconnect GitHub: open the GitHub service on this page
                  and choose Reconnect from its menu.
                </li>
              </ol>
              <div>
                <Button asChild variant="outline" size="sm">
                  <a
                    href={githubOrgSsoUrl(org)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <ExternalLink aria-hidden="true" />
                    Sign in to {org}
                  </a>
                </Button>
              </div>
            </section>
          </div>
        )}
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
