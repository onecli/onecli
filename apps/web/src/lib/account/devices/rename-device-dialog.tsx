"use client";

import { useState } from "react";
import { Button } from "@onecli/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useRenameDevice } from "@/hooks/use-devices";
import type { Device } from "@/lib/api/v2-devices";
import { NameField } from "@/lib/components/name-field";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { DEVICE_NAME_MAX, renameDeviceProblem } from "./device-words";

export interface RenameDeviceDialogProps {
  device: Pick<Device, "id" | "name">;
  onOpenChange: (open: boolean) => void;
}

/**
 * "Rename device". Mounted only while open, so each open starts from the
 * name as it is now.
 */
export const RenameDeviceDialog = ({
  device,
  onOpenChange,
}: RenameDeviceDialogProps) => {
  const rename = useRenameDevice();
  const [name, setName] = useState(device.name);
  const problem = rename.isError ? renameDeviceProblem(rename.error) : null;
  const ready = name.trim().length > 0 && name.trim() !== device.name;

  const close = (next: boolean) => {
    if (!rename.isPending) onOpenChange(next);
  };

  return (
    <Dialog open onOpenChange={close}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Rename device</DialogTitle>
          <DialogDescription>
            The name it shows here and on the agent sessions it starts.
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="flex flex-col gap-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready || rename.isPending) return;
            rename
              .mutateAsync({ deviceId: device.id, name: name.trim() })
              .then(() => onOpenChange(false))
              // Shown in the dialog, which stays open.
              .catch(() => undefined);
          }}
        >
          <NameField
            value={name}
            onChange={(next) => {
              setName(next);
              if (rename.isError) rename.reset();
            }}
            maxLength={DEVICE_NAME_MAX}
            placeholder="my-laptop"
            problem={problem?.aboutName ? problem.message : null}
          />
          {problem && !problem.aboutName ? (
            <p role="alert" className="text-destructive text-sm">
              {problem.message}
              <RequestIdLine requestId={problem.requestId} />
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => close(false)}
              disabled={rename.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" loading={rename.isPending} disabled={!ready}>
              {rename.isPending ? "Saving…" : "Save name"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
