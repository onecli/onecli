"use client";

import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { API_ORIGIN, getAuthToken } from "@/lib/api-fetch";
import { prepareMcpServer } from "@/lib/api/mcp-servers";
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

  const canSubmit = url.trim() !== "" && !working;

  const submit = async () => {
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    setWorking(true);
    setError("");
    try {
      const result = await prepareMcpServer({ url: url.trim() }, vaultId);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      const params = new URLSearchParams({ server: result.server.id });
      if (name.trim()) params.set("name", name.trim());
      const token = await getAuthToken();
      if (token) params.set("_token", token);
      if (vaultId) params.set("_workspace", vaultId);
      // The spinner stays until the browser leaves for the sign-in.
      window.location.href = `${API_ORIGIN}/v1/apps/${app.id}/authorize?${params}`;
      return;
    } catch {
      setError("OneCLI could not be reached. Try again.");
    }
    submittingRef.current = false;
    setWorking(false);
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
