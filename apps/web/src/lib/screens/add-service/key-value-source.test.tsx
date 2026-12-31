// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { NewKey } from "@/lib/api/v2-services";
import type {
  EntriesQuery,
  KeyValueInput,
  SourceEntry,
  VaultSource,
} from "@/lib/api/v2-sources";
import type { Vault } from "@/lib/api/v2-vaults";

// The forms that take a key's value send it pasted or picked, never both.

const api = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<VaultSource>>>(),
  entries:
    vi.fn<(id: string, query?: EntriesQuery) => Promise<V2Page<SourceEntry>>>(),
}));
vi.mock("@/lib/api/v2-sources", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-sources")>()),
  ...api,
}));
const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const { ApiKeyForm } = await import("./api-key-form");
const { ReplaceValueDialog } =
  await import("@/lib/screens/services/replace-value-dialog");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

const ONEPASSWORD: VaultSource = {
  id: "src-op",
  provider: "onepassword",
  name: null,
  status: "paired",
  capabilities: { browse: true, search: false },
  usedBy: 0,
  sessionsCanList: false,
  lastConnectedAt: null,
  createdAt: "2026-11-04T10:00:00.000Z",
};

const page = <T,>(data: T[]): V2Page<T> => ({ data, nextCursor: null });

const wrap = (children: ReactNode) => (
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
  >
    {children}
  </QueryClientProvider>
);

/** Picks Engineering / OpenAI / credential in the 1Password picker. */
const pickCredential = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(
    await screen.findByRole("button", { name: "Use a value from 1Password" }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  await user.click(await dialog.findByRole("option", { name: /Engineering/ }));
  await user.click(await dialog.findByRole("option", { name: /OpenAI/ }));
  await user.click(await dialog.findByRole("option", { name: /credential/ }));
};

const PICKED = {
  provider: "onepassword",
  ref: "op://vlt/itm/fld",
  label: ["Engineering", "OpenAI", "credential"],
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  vaultsApi.get.mockReset();
});

const connected = () => {
  vaultsApi.get.mockResolvedValue(aVault({ id: "v1", canManage: true }));
  api.list.mockResolvedValue(page([ONEPASSWORD]));
  api.entries.mockImplementation(async (_id, query) =>
    page(
      !query?.parent
        ? [
            {
              id: "vlt",
              kind: "folder",
              name: "Engineering",
              detail: null,
              ref: null,
            },
          ]
        : query.parent === "vlt"
          ? [
              {
                id: "vlt/itm",
                kind: "item",
                name: "OpenAI",
                detail: "Login",
                ref: null,
              },
            ]
          : [
              {
                id: "fld",
                kind: "field",
                name: "credential",
                detail: "Concealed",
                ref: "op://vlt/itm/fld",
              },
            ],
    ),
  );
};

describe("the API key form", () => {
  it("sends the picked source and no value", async () => {
    connected();
    const onSubmit = vi.fn<(key: NewKey) => void>();
    const user = userEvent.setup();
    render(
      wrap(
        <ApiKeyForm
          vaultId="v1"
          pending={false}
          problem={null}
          onSubmit={onSubmit}
          onEdit={() => {}}
          onCancel={() => {}}
          initialHost="api.openai.com"
        />,
      ),
    );
    // A link named the host: no example can replace it.
    expect(screen.queryByText("Start from an example")).toBeNull();
    await user.type(screen.getByLabelText("Name"), "OpenAI");
    await pickCredential(user);
    await user.click(screen.getByRole("button", { name: "Add service" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const body = onSubmit.mock.calls[0]?.[0];
    expect(body).toMatchObject({ kind: "api_key", source: PICKED });
    expect(body).not.toHaveProperty("value");
  });

  it("with no vault: no button, and the pasted value is sent", async () => {
    const onSubmit = vi.fn<(key: NewKey) => void>();
    const user = userEvent.setup();
    render(
      wrap(
        <ApiKeyForm
          pending={false}
          problem={null}
          onSubmit={onSubmit}
          onEdit={() => {}}
          onCancel={() => {}}
          initialHost="api.openai.com"
        />,
      ),
    );
    await user.type(screen.getByLabelText("Name"), "OpenAI");
    await user.type(screen.getByLabelText("API key or secret"), "sk-planted");
    expect(
      screen.queryByRole("button", { name: /Use a value from/ }),
    ).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add service" }));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ value: "sk-planted" });
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty("source");
    expect(vaultsApi.get).not.toHaveBeenCalled();
  });
});

describe("Replace the value", () => {
  it("replaces with a picked source", async () => {
    connected();
    const mutateAsync = vi.fn<(input: KeyValueInput) => Promise<unknown>>(
      async () => undefined,
    );
    const user = userEvent.setup();
    // A page form behind the dialog: the dialog's submit never reaches it.
    const outerSubmit = vi.fn();
    render(
      wrap(
        <form
          onSubmit={(event) => {
            event.preventDefault();
            outerSubmit();
          }}
        >
          <ReplaceValueDialog
            name="OpenAI"
            description="Agents use the new value from their next request."
            write={{
              mutateAsync,
              isPending: false,
              isError: false,
              error: null,
              reset: () => {},
            }}
            input={(value) => value}
            vaultId="v1"
            host="api.openai.com"
            open
            onOpenChange={() => {}}
            onCloseAutoFocus={() => {}}
          />
        </form>,
      ),
    );
    const replace = screen.getByRole("button", { name: "Replace" });
    expect(replace).toBeDisabled();
    await pickCredential(user);
    await waitFor(() => expect(replace).toBeEnabled());
    // A picked value is not kept here: the line about a pasted one goes.
    expect(screen.queryByText(/Encrypted\. Never shown again/)).toBeNull();
    await user.click(replace);
    expect(outerSubmit).not.toHaveBeenCalled();
    expect(mutateAsync).toHaveBeenCalledWith({ source: PICKED });
  });
});
