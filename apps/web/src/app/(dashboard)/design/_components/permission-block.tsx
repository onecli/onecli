import { PermissionControl } from "./permission-control";
import { GalleryBlock } from "./gallery-block";
import { StateCell } from "./state-cell";
import { SAMPLE_GROUPS } from "./tools-data";
import { WhatAgentsMayDo } from "./what-agents-may-do";

const MIXED_GROUP = [
  {
    title: "Write / delete",
    tools: [
      {
        name: "create_refund",
        description: "Refund all or part of a charge",
        level: "ask" as const,
      },
      {
        name: "update_customer",
        description: "Change a customer's details",
        level: "allow" as const,
      },
    ],
  },
];

const ALL_NEVER = SAMPLE_GROUPS.map((group) => ({
  ...group,
  tools: group.tools.map((tool) => ({ ...tool, level: "never" as const })),
}));

const REQUESTS_ONLY = [
  {
    title: "Requests",
    tools: [
      {
        name: "any request",
        description: "This app lists no tools: one rule for every request",
        level: "ask" as const,
      },
    ],
  },
];

export const PermissionBlock = () => (
  <GalleryBlock
    name="What agents may do"
    summary="Section 4.1: per tool Always allow, Needs approval or Never, with icon and word."
  >
    <StateCell state="control: allow, ask, never">
      <PermissionControl label="list_charges" value="allow" />
      <PermissionControl label="create_refund" value="ask" />
      <PermissionControl label="delete_customer" value="never" />
    </StateCell>
    <StateCell state="control: disabled">
      <PermissionControl label="create_refund" value="ask" disabled />
    </StateCell>
    <StateCell state="key or LLM key: one control, with words" wide>
      <PermissionControl label="GitHub deploy token" value="allow" showLabels />
    </StateCell>
    <StateCell state="default" wide>
      <WhatAgentsMayDo vault="Engineering" />
    </StateCell>
    <StateCell state="group mixed, changed and not saved" wide>
      <WhatAgentsMayDo vault="Engineering" groups={MIXED_GROUP} dirty />
    </StateCell>
    <StateCell state="saving" wide>
      <WhatAgentsMayDo vault="Engineering" dirty saving />
    </StateCell>
    <StateCell state="save failed, values kept" wide>
      <WhatAgentsMayDo
        vault="Engineering"
        dirty
        error="Could not save. Your changes are still here. Try again."
      />
    </StateCell>
    <StateCell state="service switched off" wide>
      <WhatAgentsMayDo vault="Engineering" groups={ALL_NEVER} />
    </StateCell>
    <StateCell state="read-only" wide>
      <WhatAgentsMayDo vault="Engineering" readOnly />
    </StateCell>
    <StateCell state="loading" wide>
      <WhatAgentsMayDo vault="Engineering" loading />
    </StateCell>
    <StateCell state="app with no known tools" wide>
      <WhatAgentsMayDo vault="Staging" groups={REQUESTS_ONLY} />
    </StateCell>
  </GalleryBlock>
);
