"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { useSyncExternalStore } from "react";
import { useTheme } from "next-themes";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";

const THEMES = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "system", label: "System", Icon: Monitor },
  { value: "dark", label: "Dark", Icon: Moon },
] as const;

const noopSubscribe = () => () => {};

/** Flips the whole page through next-themes. Each block already draws its
 *  dark twin, so this only checks the page frame and the shell. */
export const GalleryThemeSwitch = () => {
  const { theme, setTheme } = useTheme();
  // The server cannot know the stored theme. Until hydration, show no
  // choice, so the server HTML matches the first client render.
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
  return (
    <ToggleGroup
      type="single"
      variant="outline"
      size="sm"
      spacing={0}
      value={hydrated ? (theme ?? "system") : ""}
      onValueChange={(next) => {
        if (next) setTheme(next);
      }}
      aria-label="Page theme"
    >
      {THEMES.map(({ value, label, Icon }) => (
        <ToggleGroupItem key={value} value={value} aria-label={label}>
          <Icon />
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
};
