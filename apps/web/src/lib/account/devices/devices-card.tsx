"use client";

import { useState } from "react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import { Card } from "@onecli/ui/components/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import { useDevices } from "@/hooks/use-devices";
import type { Device, DeviceStatus } from "@/lib/api/v2-devices";
import { ShowMore } from "@/lib/components/show-more";
import { dayOrWords } from "@/lib/screens/keys/key-words";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { lastUsed } from "@/lib/screens/sessions/session-words";
import { DEVICE_STATUS_WORDS } from "./device-words";
import { RenameDeviceDialog } from "./rename-device-dialog";
import { SignOutDialog } from "./sign-out-dialog";

const STATUS_BADGE: Record<
  DeviceStatus,
  React.ComponentProps<typeof Badge>["variant"]
> = {
  signed_in: "allow",
  signed_out: "outline",
  paused: "ask",
};

/** Each optional column shows from this table width up. */
const SHOWN = {
  organization: "hidden @lg:table-cell",
  lastUsed: "hidden @2xl:table-cell",
  expires: "hidden @3xl:table-cell",
} as const;

/** Which dialog is open, and for which device. `all`: every device. */
type Acting =
  | { kind: "rename"; device: Device }
  | { kind: "sign-out"; device: Device }
  | { kind: "sign-out-all" };

/**
 * The person's devices, across every organization they are in: a row
 * each, with Rename and Sign out, and Sign out of all devices over the
 * list. A paused device (paused before devices could no longer be paused)
 * can only be signed out.
 */
export const DevicesCard = () => {
  const devices = useDevices();
  const rows = devices.data?.pages.flatMap((page) => page.data);
  // The rows are judged against the time the list was opened.
  const [now] = useState(() => Date.now());
  const [acting, setActing] = useState<Acting | null>(null);
  const close = (open: boolean) => {
    if (!open) setActing(null);
  };

  if (devices.isError && rows === undefined)
    return (
      <ScreenError
        title="Could not load your devices"
        requestId={requestIdOf(devices.error)}
        onRetry={() => void devices.refetch()}
        retrying={devices.isFetching}
      />
    );

  if (rows?.length === 0)
    return (
      <Card className="text-muted-foreground p-4 text-sm">
        <p>
          No device is signed in. Run{" "}
          <code className="text-foreground font-mono text-xs" translate="no">
            onecli login
          </code>{" "}
          in a terminal to sign one in.
        </p>
      </Card>
    );

  return (
    <div className="flex flex-col gap-3">
      <div
        className="bg-card @container overflow-hidden rounded-lg border"
        aria-busy={rows === undefined}
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Device</TableHead>
              <TableHead className={cn("w-40", SHOWN.organization)}>
                Organization
              </TableHead>
              <TableHead className={cn("w-32", SHOWN.lastUsed)}>
                Last used
              </TableHead>
              <TableHead className={cn("w-32", SHOWN.expires)}>
                Key expires
              </TableHead>
              <TableHead className="w-28">Status</TableHead>
              <TableHead className="w-44">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(rows ?? []).map((device) => (
              <TableRow key={device.id}>
                <TableCell className="max-w-0 whitespace-normal">
                  {/* Wrapped, never cut: two devices told apart only by
                      " (2)" at the end must both show it. A browser is no
                      device, so no row here is "this device". */}
                  <span className="text-sm font-medium wrap-anywhere">
                    {device.name}
                  </span>
                </TableCell>
                <TableCell
                  className={cn(
                    "text-muted-foreground max-w-40",
                    SHOWN.organization,
                  )}
                >
                  <span
                    className="block truncate"
                    title={device.organization.name}
                  >
                    {device.organization.name}
                  </span>
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.lastUsed)}
                >
                  {lastUsed(device, now)}
                </TableCell>
                <TableCell
                  className={cn("text-muted-foreground", SHOWN.expires)}
                >
                  {dayOrWords(device.expiresAt, "No key")}
                </TableCell>
                <TableCell>
                  <Badge variant={STATUS_BADGE[device.status]}>
                    {DEVICE_STATUS_WORDS[device.status]}
                  </Badge>
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex justify-end gap-1">
                    {device.status === "paused" ? null : (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Rename ${device.name}`}
                        onClick={() => setActing({ kind: "rename", device })}
                      >
                        Rename
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive-foreground"
                      aria-label={`Sign out ${device.name}`}
                      onClick={() => setActing({ kind: "sign-out", device })}
                    >
                      Sign out
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {rows === undefined ? (
          <p className="text-muted-foreground p-4 text-sm">
            Loading your devices…
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ShowMore
          noun="devices"
          hasMore={devices.hasNextPage}
          loading={devices.isFetchingNextPage}
          failed={devices.isFetchNextPageError}
          onMore={() => void devices.fetchNextPage()}
        />
        {rows && rows.length > 0 ? (
          <Button
            variant="outline"
            className="text-destructive-foreground ml-auto"
            onClick={() => setActing({ kind: "sign-out-all" })}
          >
            Sign out of all devices
          </Button>
        ) : null}
      </div>
      {acting?.kind === "rename" ? (
        <RenameDeviceDialog device={acting.device} onOpenChange={close} />
      ) : null}
      {acting?.kind === "sign-out" ? (
        <SignOutDialog device={acting.device} onOpenChange={close} />
      ) : null}
      {acting?.kind === "sign-out-all" ? (
        <SignOutDialog device={null} onOpenChange={close} />
      ) : null}
    </div>
  );
};
