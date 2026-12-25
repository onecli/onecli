"use client";

import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { usePrepareMcpServer } from "@/hooks/use-prepare-mcp-server";
import { API_ORIGIN, getAuthToken } from "@/lib/api-fetch";
import { refusalText } from "@/lib/api/v2-client";
import { ConnectLayout } from "./connect-layout";

interface McpServerFlowProps {
  app: { id: string; name: string; icon: string; darkIcon?: string };
  /** Why the last sign-in did not finish, in words for a person. */
  errorMessage?: string;
  vaultId?: string;
}

/**
 * Connect a remote MCP server: the person gives its URL, OneCLI finds how to
 * sign in there, and the browser goes on to the server's own sign-in.
 */
export const McpServerFlow = ({
  app,
  errorMessage,
  vaultId,
}: McpServerFlowProps) => {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState(errorMessage ?? "");
  const [working, setWorking] = useState(false);
  const submittingRef = useRef(false);
  const prepare = usePrepareMcpServer();

  const canSubmit = url.trim() !== "" && !working;

  const submit = async () => {
    if (!canSubmit || submittingRef.current) return;
    if (!vaultId) {
      setError("Open a vault, choose Add service, then MCP server.");
      return;
    }
    submittingRef.current = true;
    setWorking(true);
    setError("");
    // The form is given back on every way out but one: the browser leaving
    // for the sign-in, where the spinner stays until it has gone.
    let leaving = false;
    try {
      const server = await prepare.mutateAsync({ vaultId, url: url.trim() });
      const params = new URLSearchParams({ server: server.id });
      if (name.trim()) params.set("name", name.trim());
      const token = await getAuthToken();
      if (token) params.set("_token", token);
      params.set("_workspace", vaultId);
      window.location.href = `${API_ORIGIN}/v1/apps/${app.id}/authorize?${params}`;
      leaving = true;
    } catch (refused) {
      setError(refusalText(refused));
    } finally {
      if (!leaving) {
        submittingRef.current = false;
        setWorking(false);
      }
    }
  };

  return (
    <ConnectLayout
      appName={app.name}
      appIcon={app.icon}
      appDarkIcon={app.darkIcon}
      title="Connect an MCP server"
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="mcp-server-url">Server URL</Label>
          <Input
            id="mcp-server-url"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            placeholder="https://mcp.example.com/mcp"
            value={url}
            disabled={working}
            onChange={(event) => setUrl(event.target.value)}
          />
          <p className="text-xs leading-relaxed text-muted-foreground">
            You sign in on the server&apos;s own page. OneCLI keeps the token
            and adds it to your agents&apos; requests to this URL. Agents never
            see it.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="mcp-server-name">
            Name{" "}
            <span className="font-normal text-muted-foreground">
              (optional)
            </span>
          </Label>
          <Input
            id="mcp-server-name"
            autoComplete="off"
            maxLength={80}
            placeholder="The server's host"
            value={name}
            disabled={working}
            onChange={(event) => setName(event.target.value)}
          />
        </div>

        {error && (
          <p role="alert" className="text-xs leading-relaxed text-destructive">
            {error}
          </p>
        )}

        <Button type="submit" disabled={!canSubmit}>
          {working && <Loader2 className="size-4 animate-spin" />}
          {working ? "Finding the sign-in" : "Continue to sign in"}
        </Button>
      </form>
    </ConnectLayout>
  );
};
