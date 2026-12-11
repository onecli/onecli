import type { Service } from "@/lib/api/v2-services";
import type { AddServiceStart } from "@/lib/screens/add-service/add-service-words";

/** A kind of service the list can be narrowed to. Null: every kind. */
export type ServiceKindFilter = Service["kind"] | null;

/** One tab over a vault's Services, and the words the list uses on it. */
export interface ServiceKindTab {
  key: string;
  kind: ServiceKindFilter;
  /** On the bar, and on the page's loading bar. */
  label: string;
  /** How an empty list of the kind is named: "No apps in this vault". */
  noun: string;
  /** The table's second column: what its chips are on this tab. */
  column: string;
  /** The empty tab's button, and where Add service opens from it. */
  add: { label: string; start: AddServiceStart | null };
}

/**
 * The tabs over a vault's Services, in order. The second column lists the
 * hosts a service works on: an API key's are the hosts it was given, so
 * that tab calls them so, and the others show where an app or a provider
 * sends its calls.
 */
const ALL_KINDS: ServiceKindTab = {
  key: "all",
  kind: null,
  label: "All",
  noun: "services",
  column: "Works on",
  add: { label: "Add service", start: null },
};

export const SERVICE_KIND_TABS: readonly ServiceKindTab[] = [
  ALL_KINDS,
  {
    key: "app",
    kind: "app",
    label: "Apps",
    noun: "apps",
    column: "Works on",
    add: { label: "Connect an app", start: { kind: "app" } },
  },
  {
    key: "api_key",
    kind: "api_key",
    label: "API keys",
    noun: "API keys",
    column: "Host",
    add: { label: "Add an API key", start: { kind: "api_key" } },
  },
  {
    key: "llm_key",
    kind: "llm_key",
    label: "LLM keys",
    noun: "LLM keys",
    column: "Works on",
    add: { label: "Add an LLM key", start: { llm: true } },
  },
];

/** The bar's words, for the bar and for its loading stand-in. */
export const SERVICE_KIND_LABELS = SERVICE_KIND_TABS.map((tab) => tab.label);

/** The tab of a kind. All, for every kind. */
export const serviceKindTab = (kind: ServiceKindFilter): ServiceKindTab =>
  SERVICE_KIND_TABS.find((tab) => tab.kind === kind) ?? ALL_KINDS;

/** `?kind=` as the list takes it: a kind the tabs name, else every kind. */
export const serviceKindFrom = (raw: string | null): ServiceKindFilter =>
  SERVICE_KIND_TABS.find((tab) => tab.kind !== null && tab.kind === raw)
    ?.kind ?? null;
