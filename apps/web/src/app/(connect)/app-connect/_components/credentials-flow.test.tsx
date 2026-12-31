// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { guideHref } from "@/lib/components/setup-guide-link";
import { CredentialsFlow, type CredentialsFlowProps } from "./credentials-flow";

vi.mock("@/lib/api-fetch", () => ({
  apiFetch: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());

const app = {
  id: "navan",
  name: "Navan",
  icon: "/icons/navan.svg",
  connectionType: "credentials_import",
};

const fields = [
  { name: "clientId", label: "Client ID", placeholder: "xxxx" },
  {
    name: "clientSecret",
    label: "Secret Key",
    placeholder: "Enter Secret Key",
    secret: true,
  },
];

/** Renders the form for Navan's two fields in vault "w"; a test passes
 *  only the props it is about. */
const renderFlow = (props: Partial<CredentialsFlowProps> = {}) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CredentialsFlow
        vaultId="w"
        app={app}
        fields={fields}
        onSuccess={() => {}}
        {...props}
      />
    </QueryClientProvider>,
  );

describe("credential control accessibility", () => {
  it("reveals and hides a password with Tab and keyboard without submitting", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    renderFlow();
    const secret = screen.getByLabelText(/Secret Key/);
    fireEvent.change(secret, { target: { value: "kept-secret" } });
    await userEvent.tab();
    expect(secret).toHaveFocus();
    await userEvent.tab();
    const reveal = screen.getByRole("button", { name: "Show secret" });
    expect(reveal).toHaveFocus();
    expect(reveal).toHaveClass("size-11", "focus-visible:ring-2");
    expect(reveal.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    await userEvent.keyboard("{Enter}");
    expect(secret).toHaveAttribute("type", "text");
    expect(screen.getByRole("button", { name: "Hide secret" })).toHaveFocus();
    await userEvent.keyboard(" ");
    expect(secret).toHaveAttribute("type", "password");
    expect(secret).toHaveValue("kept-secret");
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("exposes required semantics, touch sizes, readable helpers and reduced motion", () => {
    renderFlow({
      fields: [
        ...fields,
        {
          name: "region",
          label: "Region",
          placeholder: "Region",
          options: [{ value: "us", label: "US" }],
          defaultValue: "us",
        },
        {
          name: "certificate",
          label: "Certificate",
          placeholder: "PEM",
          secret: false,
        },
        {
          name: "note",
          label: "Note",
          placeholder: "Optional",
          optional: true,
        },
      ],
    });
    for (const label of [/Client ID/, /Secret Key/, /Region/, /Certificate/])
      expect(screen.getByLabelText(label)).toHaveAttribute(
        "aria-required",
        "true",
      );
    for (const label of [/Client ID/, /Secret Key/, /Region/])
      expect(screen.getByLabelText(label)).toHaveClass("min-h-11");
    expect(screen.getByRole("button", { name: "Connect Navan" })).toHaveClass(
      "min-h-11",
    );
    const advanced = screen.getByRole("button", { name: "Advanced" });
    expect(advanced).toHaveClass(
      "text-muted-foreground",
      "dark:text-foreground/70",
    );
    expect(advanced.querySelector("svg")).toHaveClass(
      "motion-reduce:transition-none",
    );
    fireEvent.click(advanced);
    expect(screen.getByLabelText("Note")).toHaveAttribute(
      "aria-required",
      "false",
    );
    const label = screen.getByLabelText("Connection label");
    expect(label).toHaveAttribute("name", "label");
    expect(label).toHaveAttribute("autocomplete", "off");
    expect(document.getElementById("connect-label-help")).toHaveClass(
      "text-muted-foreground",
      "dark:text-foreground/70",
    );
    expect(
      document.getElementById(advanced.getAttribute("aria-controls") ?? ""),
    ).toHaveClass("motion-reduce:animate-none");
  });
});

describe("ordinary credentials ambient scope", () => {
  it("saves without an explicit vault using the existing API ambient/default scope", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    const fetchMock = vi.mocked(apiFetch);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ success: true, connectionId: "ordinary" })),
    );
    const onSuccess = vi.fn();
    renderFlow({ onSuccess, vaultId: undefined });
    fireEvent.change(screen.getByLabelText(/Client ID/), {
      target: { value: "client" },
    });
    fireEvent.change(screen.getByLabelText(/Secret Key/), {
      target: { value: "secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect Navan" }));
    await waitFor(() =>
      expect(onSuccess).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ connectionId: "ordinary" }),
      ),
    );
    // Not one the save made, so none is named as new.
    expect(onSuccess.mock.calls[0]?.[0]).not.toHaveProperty("connection");
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toBeUndefined();
  });
});

describe("PostgreSQL advanced defaults", () => {
  it("submits certificate verification without opening Advanced", async () => {
    const { postgres } = await import("@onecli/api/apps/postgres");
    const { apiFetch } = await import("@/lib/api-fetch");
    if (postgres.connectionMethod.type !== "api_key")
      throw new Error("Expected credentials");
    const fetchMock = vi.mocked(apiFetch);
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          connectionId: "database-proof",
          connection: { id: "database-proof", label: null },
        }),
      ),
    );
    renderFlow({
      app: {
        id: "postgres",
        name: "PostgreSQL",
        icon: "/icons/postgresql.svg",
        connectionType: "api_key",
      },
      fields: postgres.connectionMethod.fields,
    });
    expect(screen.queryByRole("combobox")).toBeNull();
    for (const [label, value] of [
      [/Password/, "local-proof-password"],
      [/Host/, "db.example.com"],
      [/Database/, "orders"],
      [/Username/, "agent_readonly"],
    ] as const) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Connect PostgreSQL" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain(
      '"sslmode":"require"',
    );
    // Encrypt only: no CA certificate is offered or sent.
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).not.toContain(
      "sslrootcert",
    );
  });
});

describe("CredentialsFlow setup guide", () => {
  it("links the setup guide in a new tab when the app has one", () => {
    renderFlow({
      app: {
        ...app,
        setupGuideUrl: "https://onecli.sh/docs/integrations/navan",
      },
    });
    const link = screen.getByRole("link", {
      name: /Follow the Navan setup guide/,
    });
    expect(link.getAttribute("href")).toBe(
      guideHref("https://onecli.sh/docs/integrations/navan"),
    );
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("shows no guide link when the app has none", () => {
    renderFlow();
    expect(screen.queryByRole("link", { name: /setup guide/ })).toBeNull();
  });
});

// A field's hint and the vendor's help link read as one line, not two.
describe("CredentialsFlow field hint", () => {
  it("puts the field hint and its help link on one line", () => {
    const field = {
      name: "apiKey",
      label: "API key",
      description: "In Circleback, go to Settings → API keys.",
      placeholder: "cb_...",
      secret: true,
      helpUrl: "https://circleback.ai/docs/api",
      helpLabel: "Get your API key",
    };
    renderFlow({ app: { ...app, connectionType: "api_key" }, fields: [field] });
    const help = screen.getByRole("link", { name: "Get your API key" });
    expect(help.getAttribute("href")).toBe(field.helpUrl);
    expect(help.getAttribute("target")).toBe("_blank");
    expect(help.parentElement?.textContent).toBe(
      `${field.description} ${field.helpLabel}`,
    );
    expect(help.parentElement).toHaveClass("dark:text-foreground/70");
  });
});

// A field with fixed choices (a region) is a dropdown, starts on its default,
// and that default is submitted even if the user never opens the dropdown.
describe("CredentialsFlow option fields", () => {
  const regionFields = [
    {
      name: "apiKey",
      label: "API key",
      placeholder: "key",
      secret: true,
    },
    {
      name: "region",
      label: "Region",
      placeholder: "Select a region",
      secret: false,
      options: [
        { value: "us", label: "US (api.pagerduty.com)" },
        { value: "eu", label: "EU (api.eu.pagerduty.com)" },
      ],
      defaultValue: "us",
    },
  ];

  it("renders a dropdown showing the default, not a text box", () => {
    renderFlow({
      app: { ...app, connectionType: "api_key" },
      fields: regionFields,
    });
    const trigger = screen.getByRole("combobox");
    expect(trigger.id).toBe("connect-region");
    expect(trigger.textContent).toContain("US (api.pagerduty.com)");
    expect(document.getElementById("connect-region")?.tagName).not.toBe(
      "INPUT",
    );
  });

  it("submits the default region without the user touching it", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    const fetchMock = vi.mocked(apiFetch);
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          connectionId: "c1",
          connection: { id: "c1", label: null },
        }),
        { status: 200 },
      ),
    );
    renderFlow({
      app: { ...app, name: "PagerDuty", connectionType: "api_key" },
      fields: regionFields,
    });
    const key = document.getElementById("connect-apiKey") as HTMLInputElement;
    fireEvent.change(key, { target: { value: "pd-key" } });
    const button = screen.getByRole("button", { name: "Connect PagerDuty" });
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = JSON.parse(
      String((fetchMock.mock.calls[0]?.[1] as RequestInit).body),
    ) as { fields: Record<string, string>; sessionId?: string };
    expect(body.fields).toEqual({ apiKey: "pd-key", region: "us" });
    // A connect is for a vault or the organization, never for one session.
    expect(body).not.toHaveProperty("sessionId");
  });
});

describe("CredentialsFlow text field default", () => {
  const awsFields = [
    { name: "accessKeyId", label: "Access Key ID", placeholder: "AKIA…" },
    {
      name: "secretAccessKey",
      label: "Secret Access Key",
      placeholder: "…",
      secret: true,
    },
    {
      name: "region",
      label: "Default Region",
      placeholder: "us-east-1",
      optional: true,
      defaultValue: "us-east-1",
    },
  ];
  const aws = { ...app, id: "aws", name: "AWS" };
  const saved = () =>
    new Response(JSON.stringify({ success: true, connectionId: "c1" }), {
      status: 200,
    });
  const sentFields = (fetchMock: { mock: { calls: unknown[][] } }) =>
    (
      JSON.parse(
        String((fetchMock.mock.calls[0]?.[1] as RequestInit).body),
      ) as { fields: Record<string, string> }
    ).fields;

  it("keeps the region under Advanced, already filled, and submits it unopened", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    const fetchMock = vi.mocked(apiFetch);
    fetchMock.mockResolvedValue(saved());
    renderFlow({ app: aws, fields: awsFields });
    // Not among the fields a person must fill.
    expect(document.getElementById("connect-region")).toBeNull();
    fireEvent.change(document.getElementById("connect-accessKeyId")!, {
      target: { value: "AKIAEXAMPLE" },
    });
    fireEvent.change(document.getElementById("connect-secretAccessKey")!, {
      target: { value: "s3cret" },
    });
    const button = screen.getByRole("button", { name: "Connect AWS" });
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(sentFields(fetchMock)).toEqual({
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "s3cret",
      region: "us-east-1",
    });
  });

  it("shows the default in the field under Advanced, where it can be changed", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    const fetchMock = vi.mocked(apiFetch);
    fetchMock.mockResolvedValue(saved());
    renderFlow({ app: aws, fields: awsFields });
    await userEvent.click(screen.getByRole("button", { name: "Advanced" }));
    const region = document.getElementById(
      "connect-region",
    ) as HTMLInputElement;
    expect(region.value).toBe("us-east-1");
    // The app's own setting leads, and the connection's label follows it.
    const label = document.getElementById("connect-label") as HTMLInputElement;
    expect(
      region.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.change(region, { target: { value: "eu-west-2" } });
    fireEvent.change(document.getElementById("connect-accessKeyId")!, {
      target: { value: "AKIAEXAMPLE" },
    });
    fireEvent.change(document.getElementById("connect-secretAccessKey")!, {
      target: { value: "s3cret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect AWS" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(sentFields(fetchMock).region).toBe("eu-west-2");
  });
});

describe("CredentialsFlow reconnect starts from what is saved", () => {
  const awsFields = [
    {
      name: "accessKeyId",
      label: "Access Key ID",
      placeholder: "AKIA…",
      prefill: true,
    },
    {
      name: "secretAccessKey",
      label: "Secret Access Key",
      placeholder: "…",
      secret: true,
      // Even a secret field that asks is never filled.
      prefill: true,
    },
    {
      name: "region",
      label: "Default Region",
      placeholder: "us-east-1",
      optional: true,
      defaultValue: "us-east-1",
      prefill: true,
    },
  ];
  const aws = { ...app, id: "aws", name: "AWS" };
  const held = (fields: unknown) =>
    new Response(JSON.stringify({ fields }), { status: 200 });
  const input = (name: string) =>
    document.getElementById(`connect-${name}`) as HTMLInputElement | null;

  it("fills the access key id and the region, never the secret, and asks for this one connection in its vault", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    const fetchMock = vi.mocked(apiFetch);
    fetchMock.mockResolvedValue(
      held({
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        // The API never answers one. The form would not take it either.
        secretAccessKey: "must-never-show",
        region: "eu-west-2",
      }),
    );
    renderFlow({ app: aws, fields: awsFields, connectionId: "c1" });
    await waitFor(() =>
      expect(input("accessKeyId")?.value).toBe("AKIAIOSFODNN7EXAMPLE"),
    );
    expect(input("secretAccessKey")?.value).toBe("");
    // Its sample key would read as the saved one.
    expect(input("secretAccessKey")?.placeholder).toBe("Enter it again");
    // A region away from the default is shown, not saved out of sight.
    await waitFor(() => expect(input("region")?.value).toBe("eu-west-2"));
    // The keyboard is on what is still to type.
    expect(input("secretAccessKey")).toHaveFocus();
    // The secret is still required.
    expect(
      screen
        .getByRole("button", { name: "Connect AWS" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    // One connection's fields, not the vault's list of connections.
    expect(url).toBe("/v2/services/c1/connect-fields");
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({ "X-Workspace-Id": "w" });
  });

  it("asks the organization for a connection that is the organization's own", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    const fetchMock = vi.mocked(apiFetch);
    fetchMock.mockResolvedValue(held({ region: "eu-west-2" }));
    renderFlow({
      app: aws,
      fields: awsFields,
      connectionId: "c1",
      vaultId: undefined,
      orgId: "org_1",
    });
    // The real region, not the default, is what a save would send.
    await waitFor(() => expect(input("region")?.value).toBe("eu-west-2"));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v2/org/connections/c1/connect-fields");
    expect(init.headers).toEqual({ "X-Organization-Id": "org_1" });
  });

  it("never replaces what the person set, however late the read lands", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    let land: (response: Response) => void = () => undefined;
    vi.mocked(apiFetch).mockReturnValue(
      new Promise<Response>((resolve) => {
        land = resolve;
      }),
    );
    renderFlow({ app: aws, fields: awsFields, connectionId: "c1" });
    // Typed, then emptied again: the field is the person's, though empty.
    const keyId = input("accessKeyId")!;
    fireEvent.change(keyId, { target: { value: "AKIATYPED" } });
    fireEvent.change(keyId, { target: { value: "" } });
    // Set back to the very default it started with: still the person's.
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    const region = await waitFor(() => input("region")!);
    fireEvent.change(region, { target: { value: "ap-south-1" } });
    fireEvent.change(region, { target: { value: "us-east-1" } });
    land(held({ accessKeyId: "AKIAIOSFODNN7EXAMPLE", region: "eu-west-2" }));
    await waitFor(() =>
      expect(vi.mocked(apiFetch).mock.results[0]?.type).toBe("return"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(input("accessKeyId")?.value).toBe("");
    expect(input("region")?.value).toBe("us-east-1");
  });

  it("still fills the fields the person did not set when the read lands late", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    let land: (response: Response) => void = () => undefined;
    vi.mocked(apiFetch).mockReturnValue(
      new Promise<Response>((resolve) => {
        land = resolve;
      }),
    );
    renderFlow({ app: aws, fields: awsFields, connectionId: "c1" });
    fireEvent.change(input("accessKeyId")!, { target: { value: "AKIATYPED" } });
    land(held({ accessKeyId: "AKIAIOSFODNN7EXAMPLE", region: "eu-west-2" }));
    await waitFor(() => expect(input("region")?.value).toBe("eu-west-2"));
    expect(input("accessKeyId")?.value).toBe("AKIATYPED");
  });

  it("leaves the keyboard where the person is typing when the read lands late", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    let land: (response: Response) => void = () => undefined;
    vi.mocked(apiFetch).mockReturnValue(
      new Promise<Response>((resolve) => {
        land = resolve;
      }),
    );
    renderFlow({ app: aws, fields: awsFields, connectionId: "c1" });
    const keyId = input("accessKeyId")!;
    await userEvent.type(keyId, "AKIANEW");
    land(held({ accessKeyId: "AKIAIOSFODNN7EXAMPLE", region: "eu-west-2" }));
    await waitFor(() => expect(input("region")?.value).toBe("eu-west-2"));
    expect(keyId).toHaveFocus();
    await userEvent.keyboard("REST");
    expect(keyId.value).toBe("AKIANEWREST");
    expect(input("secretAccessKey")?.value).toBe("");
  });

  it("saves only once the read lands, so the default never replaces the saved region", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    let land: (response: Response) => void = () => undefined;
    const saves: string[] = [];
    vi.mocked(apiFetch).mockImplementation((_path, init) => {
      if (init?.method === "POST") {
        saves.push(String(init.body));
        return Promise.resolve(
          new Response(JSON.stringify({ success: true, connectionId: "c1" })),
        );
      }
      return new Promise<Response>((resolve) => {
        land = resolve;
      });
    });
    renderFlow({ app: aws, fields: awsFields, connectionId: "c1" });
    fireEvent.change(input("accessKeyId")!, { target: { value: "AKIATYPED" } });
    fireEvent.change(input("secretAccessKey")!, {
      target: { value: "s3cret" },
    });
    // Finished before the read: the button says what it waits for, and
    // Enter in a field does not go round it.
    const button = screen.getByRole("button", {
      name: /Loading saved settings/,
    });
    expect(button).toBeDisabled();
    fireEvent.submit(screen.getByRole("form", { name: "AWS credentials" }));
    expect(saves).toEqual([]);
    land(held({ accessKeyId: "AKIAIOSFODNN7EXAMPLE", region: "eu-west-2" }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Connect AWS" }),
    );
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(JSON.parse(saves[0]!)).toMatchObject({
      fields: { accessKeyId: "AKIATYPED", region: "eu-west-2" },
    });
  });

  it("keeps the saved region when an imported file names none", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    vi.mocked(apiFetch).mockResolvedValue(
      held({ accessKeyId: "AKIAIOSFODNN7EXAMPLE", region: "eu-west-2" }),
    );
    renderFlow({
      app: aws,
      fields: awsFields,
      connectionId: "c1",
      fileImport: {
        label: "Import from credentials file",
        accept: ".json",
        keyMap: {
          aws_access_key_id: "accessKeyId",
          aws_secret_access_key: "secretAccessKey",
          region: "region",
        },
      },
    });
    await waitFor(() => expect(input("region")?.value).toBe("eu-west-2"));
    const pick = (text: string) =>
      fireEvent.change(document.querySelector('input[type="file"]')!, {
        target: { files: [new File([text], "keys.json")] },
      });
    pick("not json");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /not valid JSON/,
    );
    pick(
      JSON.stringify({
        aws_access_key_id: "AKIAFROMFILE",
        aws_secret_access_key: "from-file",
      }),
    );
    await waitFor(() =>
      expect(input("accessKeyId")?.value).toBe("AKIAFROMFILE"),
    );
    expect(input("secretAccessKey")?.value).toBe("from-file");
    expect(input("region")?.value).toBe("eu-west-2");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why a save was refused in the form, and keeps what was typed", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ error: "AWS rejected this key." }), {
        status: 400,
      }),
    );
    renderFlow({ app: aws, fields: awsFields });
    fireEvent.change(input("accessKeyId")!, { target: { value: "AKIATYPED" } });
    fireEvent.change(input("secretAccessKey")!, {
      target: { value: "s3cret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect AWS" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /AWS rejected this key\./,
    );
    expect(input("accessKeyId")?.value).toBe("AKIATYPED");
    expect(input("secretAccessKey")?.value).toBe("s3cret");
    expect(
      screen.getByRole("button", { name: "Save and retry" }),
    ).toBeEnabled();
  });

  it("starts empty for a new connection, and asks nothing", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    renderFlow({ app: aws, fields: awsFields });
    expect(input("accessKeyId")?.value).toBe("");
    expect(vi.mocked(apiFetch)).not.toHaveBeenCalled();
  });

  it("starts empty when the connection holds nothing", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    const fetchMock = vi.mocked(apiFetch);
    fetchMock.mockResolvedValue(held({}));
    renderFlow({ app: aws, fields: awsFields, connectionId: "c1" });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(input("accessKeyId")?.value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
  });

  it("shows the default region, and says so, when the connection cannot be read", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    const fetchMock = vi.mocked(apiFetch);
    fetchMock.mockResolvedValue(new Response("", { status: 500 }));
    renderFlow({ app: aws, fields: awsFields, connectionId: "c1" });
    // Advanced opens by itself: the default is not saved out of sight.
    await waitFor(() => expect(input("region")?.value).toBe("us-east-1"));
    expect(
      screen.getByText(
        "The saved settings could not be loaded. Check these before you save.",
      ),
    ).toBeVisible();
    expect(input("accessKeyId")?.value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks nothing for a form with no field to start from", async () => {
    const { apiFetch } = await import("@/lib/api-fetch");
    renderFlow({ connectionId: "c1" });
    expect(vi.mocked(apiFetch)).not.toHaveBeenCalled();
  });
});

describe("CredentialsFlow label placeholder", () => {
  it.each([
    ['e.g. "production", "dev-account"', '"production", "dev-account"'],
    ['e.g. "Orders (prod, read-only)"', "Orders (prod, read-only)"],
    [undefined, "personal, work…"],
  ])("shows %j as %j", (labelHint, placeholder) => {
    renderFlow({ app: { ...app, labelHint } });
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Connection label")).toHaveAttribute(
      "placeholder",
      placeholder,
    );
  });
});

describe("CredentialsFlow conditional certificate upload", () => {
  const caFields = [
    { name: "host", label: "Host", placeholder: "h", secret: false },
    {
      name: "sslmode",
      label: "TLS",
      placeholder: "",
      optional: true,
      options: [
        { value: "verify-full", label: "Verify" },
        { value: "require", label: "Encrypt only" },
      ],
      defaultValue: "require",
    },
    {
      name: "sslrootcert",
      label: "CA certificate",
      placeholder: "",
      optional: true,
      secret: false,
      showWhen: { field: "sslmode", value: "verify-full" },
      fileUpload: { accept: ".pem", label: "Upload certificate" },
    },
  ];

  it("hides the CA under Encrypt only and offers an upload under Verify", async () => {
    renderFlow({ fields: caFields });
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.queryByText("CA certificate")).toBeNull();
    fireEvent.change(document.querySelector('select[name="sslmode"]')!, {
      target: { value: "verify-full" },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Upload certificate/ }),
      ).toBeTruthy(),
    );
    const file = new File(
      ["-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n"],
      "ca.pem",
    );
    fireEvent.change(screen.getByLabelText("CA certificate"), {
      target: { files: [file] },
    });
    await waitFor(() => expect(screen.getByText("ca.pem")).toBeTruthy());
  });
});

describe("CredentialsFlow connection string paste", () => {
  const dbFields = [
    { name: "password", label: "Password", placeholder: "p", secret: true },
    { name: "host", label: "Host", placeholder: "h", secret: false },
    { name: "database", label: "Database", placeholder: "d", secret: false },
    { name: "username", label: "Username", placeholder: "u", secret: false },
    {
      name: "port",
      label: "Port",
      placeholder: "5432",
      secret: false,
      optional: true,
    },
  ];

  it("fills the fields, opens Advanced for a custom port, and clears the box", async () => {
    renderFlow({
      app: { ...app, database: { engine: "postgres" } },
      fields: dbFields,
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Paste a connection string/ }),
    );
    const box = screen.getByLabelText("Connection string");
    fireEvent.change(box, {
      target: { value: "postgresql://agent:s3cret@db.example.com:6543/orders" },
    });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByLabelText(/Host/)).toHaveProperty(
        "value",
        "db.example.com",
      ),
    );
    expect(screen.getByLabelText(/Database/)).toHaveProperty("value", "orders");
    expect(screen.getByLabelText(/Username/)).toHaveProperty("value", "agent");
    expect(screen.getByLabelText(/Password/)).toHaveProperty("value", "s3cret");
    expect(screen.getByLabelText("Port")).toHaveProperty("value", "6543");
    // The box closes once it has filled the form, leaving a confirmation.
    expect(screen.queryByLabelText("Connection string")).toBeNull();
    expect(
      screen.getByText(/Filled in from the connection string/),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /Paste another/ })).toBeTruthy();
  });
});

describe("CredentialsFlow option warning", () => {
  const tlsFields = [
    { name: "host", label: "Host", placeholder: "h", secret: false },
    {
      name: "sslmode",
      label: "TLS",
      placeholder: "",
      optional: true,
      options: [
        { value: "require", label: "Encrypt only" },
        {
          value: "disable",
          label: "No encryption",
          warning: "Queries cross the internet unencrypted.",
        },
      ],
      defaultValue: "require",
    },
  ];

  it("shows an option's warning only while it is chosen", async () => {
    renderFlow({ fields: tlsFields });
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.queryByText(/cross the internet unencrypted/)).toBeNull();
    fireEvent.change(document.querySelector('select[name="sslmode"]')!, {
      target: { value: "disable" },
    });
    await waitFor(() =>
      expect(screen.getByText(/cross the internet unencrypted/)).toBeTruthy(),
    );
  });
});
