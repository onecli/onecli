"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { useTheme } from "next-themes";
import { Loader2, LogOut, Monitor, Moon, Sun, UserRound } from "lucide-react";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@onecli/ui/components/dropdown-menu";
import { ACCOUNT_PATH } from "@/lib/navigation";
import { useAuth } from "@/providers/auth-provider";

export interface AccountMenuItemsProps {
  /** The person's name, or their email when they have none. */
  name: string;
  email: string | null;
  /** Rows after Account, before the theme: the dashboard's Settings. */
  children?: React.ReactNode;
  /** Runs when a row leaves for another page (the mobile sidebar closes). */
  onNavigate?: () => void;
}

/** The three theme choices, in the order the toggle draws them. */
const THEMES = [
  { value: "light", label: "Light", icon: Sun },
  { value: "system", label: "System", icon: Monitor },
  { value: "dark", label: "Dark", icon: Moon },
] as const;

/**
 * The account menu's rows, the same wherever the person opens it (the
 * sidebar's foot, the header of org creation): who is signed in, Account,
 * the caller's own rows, the theme and Sign out. Each caller owns the
 * trigger and the menu's placement.
 */
export const AccountMenuItems = ({
  name,
  email,
  children,
  onNavigate,
}: AccountMenuItemsProps) => {
  const { signOut } = useAuth();
  const { theme, setTheme } = useTheme();
  const [signingOut, setSigningOut] = useState(false);
  const themeLabelId = useId();

  return (
    <>
      <DropdownMenuLabel className="font-normal">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="truncate text-sm leading-none font-medium">{name}</p>
          {email ? (
            <p className="text-muted-foreground truncate text-xs leading-none">
              {email}
            </p>
          ) : null}
        </div>
      </DropdownMenuLabel>
      <DropdownMenuSeparator />
      <DropdownMenuItem asChild>
        <Link href={ACCOUNT_PATH} onClick={onNavigate}>
          <UserRound aria-hidden="true" />
          Account
        </Link>
      </DropdownMenuItem>
      {children}
      <DropdownMenuSeparator />
      {/* Menu radio items, so the arrow keys reach them (a Radix menu keeps
          Tab out), drawn as a segmented row: Theme on the left, three icon
          segments on the right. Picking one keeps the menu open. */}
      <div className="flex items-center justify-between gap-3 px-2 py-1.5 text-sm">
        <span id={themeLabelId}>Theme</span>
        <DropdownMenuRadioGroup
          aria-labelledby={themeLabelId}
          value={theme ?? "system"}
          onValueChange={setTheme}
          className="border-input flex rounded-md border shadow-xs"
        >
          {THEMES.map(({ value, label, icon: Icon }) => (
            <DropdownMenuRadioItem
              key={value}
              value={value}
              aria-label={`${label} theme`}
              title={`${label} theme`}
              onSelect={(event) => event.preventDefault()}
              // The segment is its own mark: no dot indicator.
              className="data-[state=checked]:bg-accent data-[state=checked]:text-accent-foreground border-input size-8 justify-center rounded-none border-l p-0 first:rounded-l-md first:border-l-0 last:rounded-r-md [&>span:first-child]:hidden"
            >
              <Icon aria-hidden="true" className="size-4" />
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </div>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        variant="destructive"
        disabled={signingOut}
        onSelect={async (event) => {
          event.preventDefault();
          setSigningOut(true);
          try {
            await signOut();
          } catch {
            setSigningOut(false);
          }
        }}
      >
        {signingOut ? (
          <Loader2 aria-hidden="true" className="animate-spin" />
        ) : (
          <LogOut aria-hidden="true" />
        )}
        {signingOut ? "Signing out…" : "Sign out"}
      </DropdownMenuItem>
    </>
  );
};
