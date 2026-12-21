import { Table } from "@onecli/ui/components/table";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { DevicesTableHead } from "./devices-table-head";

/**
 * The devices while they load: the table's own head, a loading line where
 * the rows go, and Sign out of all devices under it. The page's skeleton
 * and the card's own wait draw this same picture.
 */
export const DevicesCardSkeleton = () => (
  <div className="flex flex-col gap-3">
    <div
      className="bg-card @container overflow-hidden rounded-lg border"
      aria-busy="true"
    >
      <Table>
        <DevicesTableHead />
      </Table>
      <p className="text-muted-foreground p-4 text-sm">Loading your devices…</p>
    </div>
    <div className="flex justify-end">
      <ButtonSkeleton label="Sign out of all devices" outline />
    </div>
  </div>
);
