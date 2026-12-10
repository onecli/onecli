import { Button } from "@onecli/ui/components/button";
import { MoveFields, type MoveFieldsProps } from "./move-fields";

export interface MoveDialogFrameProps extends MoveFieldsProps {
  service: string;
  /** The org has one vault: nothing to move to. */
  noOtherVault?: boolean;
}

/** The move confirm drawn in place, for the gallery's state cells. The
 *  same card the AlertDialog shows, without the portal and the backdrop. */
export const MoveDialogFrame = ({
  service,
  noOtherVault = false,
  ...fields
}: MoveDialogFrameProps) => (
  <div className="bg-card grid w-full max-w-lg gap-4 rounded-xl border p-6 shadow-lg">
    <div className="grid gap-1.5">
      <h3 className="text-lg font-semibold">Move &ldquo;{service}&rdquo;?</h3>
      <p className="text-muted-foreground text-sm">
        Agent sessions on the vault it leaves lose it. Agent sessions on the new
        vault can use it from their next request.
      </p>
    </div>
    {noOtherVault ? (
      <>
        <p className="bg-muted text-muted-foreground rounded-md px-3 py-2 text-sm">
          You have no other vault.{" "}
          <Button variant="link" className="h-auto p-0 text-sm">
            New vault
          </Button>
        </p>
        <div className="flex justify-end">
          <Button variant="outline">Cancel</Button>
        </div>
      </>
    ) : (
      <MoveFields {...fields} />
    )}
  </div>
);
