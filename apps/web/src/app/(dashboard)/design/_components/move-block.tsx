import { GalleryBlock } from "./gallery-block";
import { MoveDialog } from "./move-dialog";
import { MoveDialogFrame } from "./move-dialog-frame";
import { StateCell } from "./state-cell";
import { VaultPickerList } from "./vault-picker-list";

export const MoveBlock = () => (
  <GalleryBlock
    name="Move dialog"
    summary="Section 4.4: a confirm that names the target. Built on AlertDialog, Popover and Command."
  >
    <StateCell state="open it (a real AlertDialog)">
      <MoveDialog service="GitHub deploy token" from="Engineering" />
    </StateCell>
    <StateCell state="vault picker (Command), open">
      <VaultPickerList selected="engineering" className="w-64" />
    </StateCell>
    <StateCell state="no vault picked: Move disabled" wide>
      <MoveDialogFrame service="GitHub deploy token" from="Engineering" />
    </StateCell>
    <StateCell state="picked" wide>
      <MoveDialogFrame
        service="GitHub deploy token"
        from="Engineering"
        to="staging"
      />
    </StateCell>
    <StateCell state="moving" wide>
      <MoveDialogFrame
        service="GitHub deploy token"
        from="Engineering"
        to="staging"
        moving
      />
    </StateCell>
    <StateCell state="failed, nothing changed" wide>
      <MoveDialogFrame
        service="GitHub deploy token"
        from="Engineering"
        to="staging"
        error="Could not move it. Nothing changed. Try again."
      />
    </StateCell>
    <StateCell state="only one vault" wide>
      <MoveDialogFrame
        service="GitHub deploy token"
        from="Private"
        noOtherVault
      />
    </StateCell>
  </GalleryBlock>
);
