"use client";

import { Cloud } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { UpgradeDialogShell } from "@/lib/components/upgrade-dialog-shell";

export interface AvailableOnCloudDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The name of what was picked, as the reader knows it. */
  title: string;
}

/**
 * Opens when someone picks a control this build does not have. It names
 * what was picked and points at the hosted product, as the card of the same
 * name does: a plain link out, with no price and no checkout.
 */
export const AvailableOnCloudDialog = ({
  open,
  onOpenChange,
  title,
}: AvailableOnCloudDialogProps) => (
  <UpgradeDialogShell
    open={open}
    onOpenChange={onOpenChange}
    icon={<Cloud aria-hidden="true" className="text-muted-foreground size-6" />}
    title={title}
    description="Available on OneCLI Cloud."
    footer={
      <Button asChild className="w-full">
        <a
          href="https://app.onecli.sh"
          target="_blank"
          rel="noopener noreferrer"
        >
          Open OneCLI Cloud
        </a>
      </Button>
    }
  />
);
