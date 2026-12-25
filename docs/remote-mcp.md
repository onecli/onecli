# Remote MCP servers

OneCLI can connect to any remote MCP server that signs in with OAuth. You give it the server's URL. Your agents then call that URL with no credential, and the gateway adds the token.

## Connect a server

1. Open a vault, then **Add service** and choose **MCP server**.
2. Paste the server's URL, for example `https://mcp.example.com/mcp`.
3. Sign in on the server's own page. OneCLI never sees your password.

OneCLI reads the server's sign-in details from the URL, registers itself as a client there, and signs you in with PKCE. You may give the service a name. Without one it is named after the server's host.

Connect the same server twice to use two accounts. Each sign-in is its own service.

OneCLI registers itself anew each time you enter a URL. If a server forgets OneCLI and its sign-in page says the client is unknown, enter the server's URL again.

## What the gateway does

- It adds the token to requests for the server's URL and any path under it. A server at `https://mcp.example.com/mcp` gets its token on `/mcp` and `/mcp/messages`, never on `/mcpx`, another host, another port or plain `http`.
- It renews the token before it ends, at the token address the server published when you connected.
- It also renews the token when the server answers 401 to it, which is how a server that gives a token no end date says the token is over. The agent's next call carries the new token. A call with no body is sent again by the gateway itself.
- When the server refuses to renew, or gave nothing to renew with, the service shows **Reconnect** or the agent is told to ask you. Sign in again from the service's page. Its permissions stay as they were.

The agent is never given the token. Point the agent's MCP client at the server's URL with no authentication.

## Permissions

A remote MCP server has one permission level for all its calls: **Allow**, **Ask** or **Never**. A new server starts at **Allow**. With **Ask**, a person approves every call, including the one that lists the server's tools.

## Limits

- The URL must start with `https://`, name a public host, and use the default port.
- The server must support OAuth with PKCE (S256). A server that takes only an API key is added as a key, not here.
- The server must let a client register itself (dynamic client registration) without a client secret.
- A host that belongs to one of OneCLI's built-in apps is connected as that app.
- A server is connected in one vault. There is no organization-wide MCP server yet.
