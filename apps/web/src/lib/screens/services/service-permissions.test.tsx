// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keyPermissionsOf } from "@onecli/api/apps/key-permissions";
import { useService } from "@/hooks/use-services";
import type { ServicePermissions as Permissions } from "@/lib/api/v2-services";
import { aService, aSummary, permissionsAt } from "./service-fixtures";

const api = vi.hoisted(() => ({
  get: vi.fn(),
  permissions: vi.fn(),
  refreshPermissions: vi.fn(),
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  get: api.get,
  permissions: api.permissions,
  refreshPermissions: api.refreshPermissions,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { toast } = await import("sonner");
const { ServicePermissions } = await import("./service-permissions");

const tab = (
  app: string,
  missingPermissions: boolean,
  known: { appName: string | null; signsIn: boolean | null },
) => (
  <ServicePermissions
    service={aService({
      kind: "app",
      app,
      name: "EU account",
      permissionSummary: aSummary({ missingPermissions }),
      // What the API answers for the app, in the list's row too.
      keyPermissions: keyPermissionsOf(app, null),
    })}
    {...known}
    vaultName="Engineering"
    layout="sheet"
    onCancel={() => {}}
    lead={<p>When it applies</p>}
  />
);

const UNKNOWN = { appName: null, signsIn: null };

const show = (app: string, missingPermissions: boolean) => {
  const client = new QueryClient();
  return render(tab(app, missingPermissions, UNKNOWN), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// The page opened by its address: how the app connects is read beside the
// permissions, and a button that waited for it would push the tools down.
describe("the permissions while how the app connects is not known", () => {
  const onTheirWay = () =>
    api.permissions.mockReturnValue(new Promise<Permissions>(() => {}));

  it.each([
    ["gmail", "Add permissions"],
    ["aws", "Add permissions"],
    ["pagerduty", "About roles"],
  ])("%s: the note keeps the place of its button", (app, words) => {
    onTheirWay();
    show(app, true);
    expect(
      within(screen.getByTestId("loading-note")).getByText(words),
    ).toBeInTheDocument();
  });

  it("a key with nothing missing has its refresh beside the first line", () => {
    onTheirWay();
    show("aws", false);
    expect(
      screen.getByRole("button", { name: "Refresh permissions" }),
    ).toBeInTheDocument();
  });

  it("an app that signs in has no refresh", () => {
    onTheirWay();
    show("gmail", false);
    expect(
      screen.queryByRole("button", { name: "Refresh permissions" }),
    ).toBeNull();
  });

  // PagerDuty's note names the app. The service's own name stood in for it,
  // and the words changed when the app's landed.
  it("a note that names the app is shown once the app is known", async () => {
    const landed = permissionsAt("allow", {
      tools: [
        {
          tool: "list_incidents",
          name: "List incidents",
          class: "read",
          level: "allow",
          granted: true,
        },
      ],
      notGranted: [{ scope: "write", name: "Make changes", description: "" }],
    });
    api.permissions.mockResolvedValue(landed);
    const { rerender } = show("pagerduty", true);
    await vi.waitFor(() =>
      expect(api.permissions.mock.settledResults[0]?.type).toBe("fulfilled"),
    );
    expect(screen.getByTestId("loading-note")).toBeInTheDocument();
    expect(screen.queryByText(/EU account/)).toBeNull();

    rerender(tab("pagerduty", true, { appName: "PagerDuty", signsIn: false }));
    expect(
      await screen.findByText(
        "Change the role of the key's user in PagerDuty, then refresh.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("loading-note")).toBeNull();
  });

  it("with nothing missing, the tools do not wait for it", async () => {
    api.permissions.mockResolvedValue(
      permissionsAt("allow", {
        tools: [
          {
            tool: "get_message",
            name: "Read message",
            class: "read",
            level: "allow",
            granted: true,
          },
        ],
      }),
    );
    show("gmail", false);
    expect(await screen.findByText("Read message")).toBeInTheDocument();
  });
});

describe("a key's permissions, read again", () => {
  const withClient = (panel: React.ReactNode) => {
    const client = new QueryClient();
    render(<QueryClientProvider client={client}>{panel}</QueryClientProvider>);
  };
  const read = (missing: boolean) =>
    permissionsAt("allow", {
      tools: [
        {
          tool: "s3_read_objects",
          name: "Read objects",
          class: "read",
          level: "allow",
          granted: true,
        },
      ],
      notGranted: missing
        ? [{ scope: "aws:ec2", name: "EC2", description: "" }]
        : [],
    });

  /** The panel's own read of the service, which a refresh asks for again. */
  const Panel = () => {
    const service = useService("svc1");
    return (
      <>
        <h1>{service.data?.name}</h1>
        {tab("aws", true, { appName: "AWS", signsIn: false })}
      </>
    );
  };

  const pressRefresh = async (stillMissing: boolean) => {
    // Answers after the permissions are drawn, as over a network.
    api.get.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve(aService({ name: "EU account" })), 60),
        ),
    );
    api.permissions.mockResolvedValue(read(true));
    api.refreshPermissions.mockResolvedValue(read(stillMissing));
    withClient(<Panel />);
    await screen.findByText("Missing permission: EC2");
    await screen.findByRole("heading", { name: "EU account" });
    await userEvent.click(
      screen.getByRole("button", { name: "Refresh permissions" }),
    );
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("AWS permissions refreshed"),
    );
  };

  // The note goes, and the button that was pressed with it.
  it("nothing missing any more: says so, and keeps the keyboard on Refresh", async () => {
    await pressRefresh(false);
    expect(screen.queryByText("Missing permission: EC2")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Refresh permissions" }),
    ).toHaveFocus();
  });

  it("still missing: says so, and the note stays", async () => {
    await pressRefresh(true);
    expect(screen.getByText("Missing permission: EC2")).toBeInTheDocument();
  });

  it("takes no keyboard on arrival", async () => {
    api.permissions.mockResolvedValue(read(true));
    withClient(tab("aws", true, { appName: "AWS", signsIn: false }));
    await screen.findByText("Missing permission: EC2");
    expect(document.body).toHaveFocus();
  });

  // The catalogue did not load. The service's own name is an account's
  // here, so the note names no place.
  it("the note never names an account as the place to go", async () => {
    api.permissions.mockResolvedValue(read(true));
    withClient(tab("aws", true, { appName: null, signsIn: false }));
    expect(
      await screen.findByText("Agents can't use it until you add it."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/EU account/)).toBeNull();
  });
});
