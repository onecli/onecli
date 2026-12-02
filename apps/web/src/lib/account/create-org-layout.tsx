"use client";

import { ChevronsUpDown } from "lucide-react";
import { Avatar, AvatarFallback } from "@onecli/ui/components/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";
import { BrandWordmark } from "@/lib/components/brand-wordmark";
import { getInitials } from "@/lib/user-display";
import { useAuth } from "@/providers/auth-provider";
import { AccountMenuItems } from "./account-menu-items";
import { useOwnName } from "@/lib/account/use-own-name";

/**
 * Org creation's frame: the logo and the account menu, the same rows as the
 * dashboard's (`AccountMenuItems`) minus Settings, which needs an
 * organization. The theme is picked in that menu, as in the dashboard.
 */
export default function CreateOrgLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { user } = useAuth();
  const ownName = useOwnName();
  const email = user?.email ?? null;
  const name = ownName || email || "Account";

  return (
    <div className="flex min-h-svh flex-col">
      <header className="mx-auto flex h-14 w-full max-w-5xl shrink-0 items-center justify-between border-b px-6">
        <BrandWordmark width={110} preload />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="hover:bg-accent data-[state=open]:bg-accent focus-visible:ring-ring/50 flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 transition-colors outline-none focus-visible:ring-[3px]"
            >
              <Avatar aria-hidden="true" className="size-8 rounded-full">
                <AvatarFallback className="bg-primary text-primary-foreground rounded-full text-xs font-medium">
                  {getInitials(ownName, email)}
                </AvatarFallback>
              </Avatar>
              <span className="hidden min-w-0 text-left text-sm leading-tight sm:grid">
                <span className="truncate font-medium">{name}</span>
                {email ? (
                  <span className="text-muted-foreground truncate text-xs">
                    {email}
                  </span>
                ) : null}
              </span>
              <ChevronsUpDown
                aria-hidden="true"
                className="text-muted-foreground size-4"
              />
              {/* Named by what it shows (axe label-content-name-mismatch),
                  then what it opens. */}
              <span className="sr-only">, account menu</span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-60 rounded-lg">
            <AccountMenuItems name={name} email={email} />
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <div className="flex flex-1 flex-col items-center overflow-y-auto px-4 pt-[10vh] pb-4 md:px-8">
        {children}
      </div>
    </div>
  );
}
