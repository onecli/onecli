"use client";

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import type { QueryKeys } from "@/lib/api/keys";
import { fetchAllPages, firstPage } from "@/lib/api/pagination";
import {
  listDevices,
  renameDevice,
  signOutAllDevices,
  signOutDevice,
  type Device,
} from "@/lib/api/v2-devices";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import { usePollUntilFound } from "./use-poll-until-found";

/**
 * The person's devices (`GET /v2/me/devices`), newest first, a page at a
 * time. On `/account` (no organization named) it spans every organization
 * the person is in.
 */
export const useDevices = () => {
  const queryKeys = useQueryKeys();
  return useInfiniteQuery({
    queryKey: queryKeys.v2.devices.list(),
    queryFn: ({ pageParam }) => listDevices(pageParam),
    initialPageParam: firstPage(),
    getNextPageParam: (last) => last.nextCursor,
    retry: retryUnlessRefused,
  });
};

/** Every one of the person's devices, page after page, up to 1000. */
export const listAllDevices = (): Promise<Device[]> =>
  fetchAllPages((cursor) => listDevices(cursor ?? null, 100), 1000);

/**
 * Whether one of the person's devices is signed in to this organization:
 * then `onecli login` was run on a computer of theirs, and My computer
 * needs only its one command.
 */
export const useSignedInDevice = (orgId: string) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.devices.signedIn(),
    queryFn: async () =>
      (await listAllDevices()).some(
        (device) =>
          device.status === "signed_in" && device.organization.id === orgId,
      ),
    retry: retryUnlessRefused,
  });
};

/** How many of the person's newest devices the first-run check reads. */
const ARRIVAL_DEVICES = 10;

/**
 * First-run check: a terminal signed in with `onecli login`. The person's
 * newest devices in this organization are asked for every 2 s until one of
 * them is signed in.
 */
export const useDeviceArrival = (enabled: boolean) => {
  const queryKeys = useQueryKeys();
  return usePollUntilFound(
    queryKeys.v2.devices.firstDevice(),
    async () =>
      (await listDevices(null, ARRIVAL_DEVICES)).data.find(
        (device) => device.status === "signed_in",
      ) ?? null,
    enabled,
  );
};

/**
 * What a sign-out makes stale: the devices, and the agent sessions they
 * started (which end) with the vaults that count them.
 */
const afterSignOut = (queryClient: QueryClient, queryKeys: QueryKeys) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.devices.root() }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.agentSessions.root(),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
  ]);

export interface RenameDeviceInput {
  deviceId: string;
  name: string;
}

/** Renames a device (`PATCH /v2/me/devices/{id}`). A refusal shows in the
 *  dialog that sent it. */
export const useRenameDevice = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<Device, Error, RenameDeviceInput>({
    mutationFn: ({ deviceId, name }) => renameDevice(deviceId, { name }),
    onSuccess: () => {
      toast.success("Device renamed");
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.v2.devices.root() }),
  });
};

/** Signs one device out (`DELETE /v2/me/devices/{id}`): its key stops and
 *  its agent sessions end. */
export const useSignOutDevice = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (deviceId) => signOutDevice(deviceId),
    onSuccess: () => {
      toast.success("Device signed out");
    },
    onSettled: () => afterSignOut(queryClient, queryKeys),
  });
};

/** Signs out every device of the person (`DELETE /v2/me/devices`). */
export const useSignOutAllDevices = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, void>({
    mutationFn: () => signOutAllDevices(),
    onSuccess: () => {
      toast.success("Signed out of all devices");
    },
    onSettled: () => afterSignOut(queryClient, queryKeys),
  });
};
