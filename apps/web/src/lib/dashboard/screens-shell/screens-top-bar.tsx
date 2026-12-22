"use client";

import { SidebarTrigger } from "@onecli/ui/components/sidebar";
import { CreditsPill } from "@private/credits-pill";
import { OrgSwitcherSlot } from "@private/org-switcher";
import { ScreensApprovalsBell } from "./screens-approvals-bell";
import { ScreensVaultSwitcher } from "./screens-vault-switcher";

export interface ScreensTopBarProps {
  /** The organization the shell is about. Null: the person has none (the
   *  profile of a new account), and the bar holds no switcher. */
  orgId: string | null;
}

/**
 * The top bar: the sidebar's toggle, then the two switchers, the
 * organization's (where the build has one, `@private/org-switcher`) and
 * the vault's. On the right: the bell, and the credits (hosted only,
 * `@private/credits-pill`). On a touch screen each control takes taps from
 * a 44px box (`touch-reach`): the bar is 48px tall, and the controls stand
 * 8px apart, as far as a 28px control reaches sideways.
 */
export const ScreensTopBar = ({ orgId }: ScreensTopBarProps) => (
  <header
    data-slot="screens-top-bar"
    className="bg-background sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b px-4"
  >
    <SidebarTrigger className="-ml-2 touch-reach" />
    {orgId !== null ? (
      <nav
        aria-label="Organization and vault"
        className="flex min-w-0 items-center gap-1"
      >
        <OrgSwitcherSlot orgId={orgId} />
        <ScreensVaultSwitcher orgId={orgId} />
      </nav>
    ) : null}
    <div className="min-w-0 flex-1" />
    <ScreensApprovalsBell />
    <CreditsPill />
  </header>
);
