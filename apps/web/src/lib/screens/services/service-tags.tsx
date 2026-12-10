import { Badge } from "@onecli/ui/components/badge";
import type { Service } from "@/lib/api/v2-services";
import { KIND_WORDS, stateWords } from "./service-words";

export interface ServiceTagsProps {
  service: Pick<Service, "kind" | "state">;
  /** Leave the kind out, for a row that writes it on its own line. */
  hideKind?: boolean;
}

/** A service's kind, and a second tag when agent sessions cannot use it right now. */
export const ServiceTags = ({
  service,
  hideKind = false,
}: ServiceTagsProps) => {
  const state = stateWords(service.state);
  return (
    <>
      {hideKind ? null : (
        <Badge variant="secondary">{KIND_WORDS[service.kind]}</Badge>
      )}
      {state ? <Badge variant="ask">{state}</Badge> : null}
    </>
  );
};
