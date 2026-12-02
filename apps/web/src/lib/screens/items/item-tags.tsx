import { Badge } from "@onecli/ui/components/badge";
import type { Item } from "@/lib/api/v2-items";
import { KIND_WORDS, stateWords } from "./item-words";

export interface ItemTagsProps {
  item: Pick<Item, "kind" | "state">;
  /** Leave the kind out, for a row that writes it on its own line. */
  hideKind?: boolean;
}

/** An item's kind, and a second tag when agents cannot use it right now. */
export const ItemTags = ({ item, hideKind = false }: ItemTagsProps) => {
  const state = stateWords(item.state);
  return (
    <>
      {hideKind ? null : (
        <Badge variant="secondary">{KIND_WORDS[item.kind]}</Badge>
      )}
      {state ? <Badge variant="ask">{state}</Badge> : null}
    </>
  );
};
