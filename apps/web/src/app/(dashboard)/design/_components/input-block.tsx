import { Eye, Search } from "lucide-react";
import { Input } from "@onecli/ui/components/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { Kbd } from "@onecli/ui/components/kbd";
import { Label } from "@onecli/ui/components/label";
import { FORCED } from "./forced-states";
import { GalleryBlock } from "./gallery-block";
import { StateCell } from "./state-cell";

// Every block renders twice (light and dark), so labels wrap their field
// rather than point at an id that would be duplicated.
export const InputBlock = () => (
  <GalleryBlock
    name="Input"
    summary="Text field, search with a key hint (input-group and kbd), secret with an eye."
  >
    <StateCell state="default and placeholder" stack>
      <Label className="flex-col items-stretch gap-1.5 text-sm font-medium">
        Name
        <Input placeholder="Staging" />
      </Label>
    </StateCell>
    <StateCell state="hover" stack>
      <Input
        defaultValue="Engineering"
        className={FORCED.hoverInput}
        aria-label="Vault name"
      />
    </StateCell>
    <StateCell state="focus" stack>
      <Input
        defaultValue="Engineering"
        className={FORCED.focusInput}
        aria-label="Vault name"
      />
    </StateCell>
    <StateCell state="disabled and read-only" stack>
      <Input defaultValue="Private" disabled aria-label="Vault name" />
      <Input defaultValue="you@example.com" readOnly aria-label="Email" />
    </StateCell>
    <StateCell state="error" stack>
      <Input defaultValue="api github com" aria-invalid aria-label="Host" />
      <p className="text-destructive-foreground text-xs">
        Enter a host, like api.github.com
      </p>
    </StateCell>
    <StateCell state="search with key hint" stack>
      <InputGroup>
        <InputGroupAddon>
          <Search />
        </InputGroupAddon>
        <InputGroupInput placeholder="Search" aria-label="Search" />
        <InputGroupAddon align="inline-end">
          <Kbd>⌘K</Kbd>
        </InputGroupAddon>
      </InputGroup>
    </StateCell>
    <StateCell state="search, no results" stack>
      <InputGroup>
        <InputGroupAddon>
          <Search />
        </InputGroupAddon>
        <InputGroupInput defaultValue="zzz" aria-label="Search vaults" />
      </InputGroup>
      <p className="text-muted-foreground text-xs">
        No vault matches &ldquo;zzz&rdquo;.
      </p>
    </StateCell>
    <StateCell state="secret, hidden" stack>
      <InputGroup>
        <InputGroupInput
          type="password"
          defaultValue="sample-value"
          aria-label="API key value"
          className="font-mono"
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton size="icon-xs" aria-label="Show value">
            <Eye />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </StateCell>
  </GalleryBlock>
);
