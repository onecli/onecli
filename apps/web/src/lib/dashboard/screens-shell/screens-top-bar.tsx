"use client";

import { SidebarTrigger } from "@onecli/ui/components/sidebar";
import { CreditsPill } from "@private/credits-pill";
import { ApprovalsBell } from "@/lib/components/approvals";
import { ScreensApprovalsBell } from "./screens-approvals-bell";

/**
 * The 3.0 top bar: the sidebar's toggle on the left; the credits (hosted
 * only, `@private/credits-pill`) and the bell on the right.
 *
 * Under `/o/<orgId>` the bell is `ScreensApprovalsBell`, on
 * `/v2/approvals`: a badge with what waits on the person, leading to the
 * waiting box. The older bell asks the gateway about one `/w/<id>`
 * workspace and draws nothing under `/o/`; it stays for those pages.
 */
export const ScreensTopBar = () => (
  <header
    data-slot="screens-top-bar"
    className="bg-background sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b px-4"
  >
    <SidebarTrigger className="-ml-2" />
    <div className="min-w-0 flex-1" />
    <ScreensApprovalsBell />
    <ApprovalsBell />
    <CreditsPill />
  </header>
);
