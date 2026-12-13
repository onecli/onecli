// @vitest-environment jsdom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  ChangeAgentSession,
} from "@/lib/api/v2-agent-sessions";
import { stubMatchMedia } from "@/test/match-media";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const sessionsApi = vi.hoisted(() => ({
  change:
    vi.fn<(id: string, body: ChangeAgentSession) => Promise<AgentSession>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...sessionsApi,
}));

const { ChangeSessionEndDialog } = await import("./change-session-end-dialog");
const { aSession } = await import("./session-fixtures");
const { V2ApiError } = await import("@/lib/api/v2-client");

const DAY_MS = 24 * 60 * 60 * 1000;

/** A day as a date field holds it, where the test runs. */
const dayOf = (at: Date): string =>
  `${String(at.getFullYear())}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

/** A session that ends 60 days from now: a long one, with a real date. */
const LONG_END = new Date(Date.now() + 60 * DAY_MS);
const DATED = aSession({ expiresAt: LONG_END.toISOString() });

const refusal = (status: number, message = "from the api") =>
  new V2ApiError({
    status,
    code: null,
    message,
    details: [],
    requestId: "req-7",
  });

/** The dialog as a page holds it: a button opens it, and it closes itself. */
const Harness = ({ session }: { session: AgentSession }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <ChangeSessionEndDialog
        session={session}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
};

const openDialog = async (session: AgentSession = DATED) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness session={session} />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Open" }));
  return within(await screen.findByRole("dialog"));
};

const choose = async (
  dialog: ReturnType<typeof within>,
  option: string,
): Promise<void> => {
  await userEvent.click(dialog.getByRole("combobox", { name: "New end" }));
  await userEvent.click(await screen.findByRole("option", { name: option }));
};

const save = (dialog: ReturnType<typeof within>) =>
  userEvent.click(dialog.getByRole("button", { name: "Save" }));

beforeEach(() => {
  stubMatchMedia();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  sessionsApi.change.mockReset();
});

describe("Change end, refused", () => {
  it.each([
    [
      403,
      "This session is no longer here, or you can no longer use its vault.",
    ],
    [
      404,
      "This session is no longer here, or you can no longer use its vault.",
    ],
    [
      409,
      "This session is over, so its end cannot move. Start it again instead.",
    ],
    [500, "Could not move the session's end. Try again."],
  ])(
    "a %i says so in the dialog, which stays open, with the request id",
    async (status, words) => {
      sessionsApi.change.mockRejectedValue(refusal(status));
      const dialog = await openDialog();
      await choose(dialog, "In 7 days");
      await save(dialog);
      const alert = await dialog.findByRole("alert");
      expect(alert).toHaveTextContent(words);
      expect(alert).toHaveTextContent("Request id: req-7");
      // The API's own sentence is for a 422 only.
      expect(alert).not.toHaveTextContent("from the api");
      expect(dialog.getByRole("button", { name: "Save" })).toBeEnabled();
    },
  );

  it("a 422 shows the API's own sentence", async () => {
    sessionsApi.change.mockRejectedValue(
      refusal(422, "A session started by a key cannot outlive the key."),
    );
    const dialog = await openDialog();
    await choose(dialog, "In 90 days");
    await save(dialog);
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent(
      "A session started by a key cannot outlive the key.",
    );
    expect(alert).not.toHaveTextContent("Could not move");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("a new choice clears the refusal", async () => {
    sessionsApi.change.mockRejectedValue(refusal(500));
    const dialog = await openDialog();
    await choose(dialog, "In 7 days");
    await save(dialog);
    await dialog.findByRole("alert");
    await choose(dialog, "In 1 day");
    await waitFor(() => expect(dialog.queryByRole("alert")).toBeNull());
  });
});

describe("Change end, on a date", () => {
  const typeDay = (dialog: ReturnType<typeof within>, day: string) =>
    fireEvent.change(dialog.getByLabelText("The day it ends"), {
      target: { value: day },
    });

  it("a day that is past is refused under the field, and nothing is sent", async () => {
    const dialog = await openDialog();
    typeDay(dialog, "2020-01-01");
    // Nothing is said before Save.
    expect(dialog.queryByRole("alert")).toBeNull();
    await save(dialog);
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "Choose today or a later day.",
    );
    expect(dialog.getByLabelText("The day it ends")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(sessionsApi.change).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("a day beyond 90 days is refused under the field, and nothing is sent", async () => {
    const dialog = await openDialog();
    typeDay(dialog, dayOf(new Date(Date.now() + 120 * DAY_MS)));
    await save(dialog);
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "A session ends within 90 days. Choose an earlier day.",
    );
    expect(sessionsApi.change).not.toHaveBeenCalled();
  });

  it("an emptied day is refused, and nothing is sent", async () => {
    const dialog = await openDialog();
    typeDay(dialog, "");
    await save(dialog);
    expect(await dialog.findByRole("alert")).toHaveTextContent("Choose a day.");
    expect(sessionsApi.change).not.toHaveBeenCalled();
  });

  it("a good day is sent as the end of that day, alone", async () => {
    sessionsApi.change.mockResolvedValue(DATED);
    const dialog = await openDialog();
    const at = new Date(Date.now() + 30 * DAY_MS);
    typeDay(dialog, dayOf(at));
    await save(dialog);
    const last = new Date(
      at.getFullYear(),
      at.getMonth(),
      at.getDate(),
      23,
      59,
      59,
    );
    await waitFor(() =>
      expect(sessionsApi.change.mock.calls).toEqual([
        ["s1", { expiresAt: last.toISOString() }],
      ]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("Change end, the other choices", () => {
  it("When I end it, for a session that has a date, sends no end at all", async () => {
    sessionsApi.change.mockResolvedValue(aSession());
    const dialog = await openDialog();
    await choose(dialog, "When I end it");
    expect(
      dialog.getByText("Its token works until someone ends the session."),
    ).toBeInTheDocument();
    await save(dialog);
    await waitFor(() =>
      expect(sessionsApi.change.mock.calls).toEqual([
        ["s1", { noExpiry: true }],
      ]),
    );
  });

  it("says which end the session has now", async () => {
    const dated = await openDialog();
    expect(
      dated.getByText(/^It ends .* now\. A new end replaces it\.$/),
    ).toBeInTheDocument();
  });

  it("says a session with no end runs until someone ends it", async () => {
    const dialog = await openDialog(aSession());
    expect(
      dialog.getByText(
        "It runs until someone ends it now. A new end replaces that.",
      ),
    ).toBeInTheDocument();
  });
});

// The harm the dialog's own comment names: Save alone must never cut a
// long session short. A choice left behind by a cancelled opening would.
describe("Change end, opened a second time", () => {
  it("starts on the session's own end again, and Save alone sends nothing", async () => {
    const dialog = await openDialog();
    await choose(dialog, "In 1 hour");
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    const again = within(await screen.findByRole("dialog"));
    expect(again.getByRole("combobox", { name: "New end" })).toHaveTextContent(
      "On a date",
    );
    expect(again.getByLabelText("The day it ends")).toHaveValue(
      dayOf(LONG_END),
    );
    await save(again);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sessionsApi.change).not.toHaveBeenCalled();
  });

  it("drops the last opening's refusal and its date check", async () => {
    sessionsApi.change.mockRejectedValue(refusal(409));
    const dialog = await openDialog();
    await choose(dialog, "In 7 days");
    await save(dialog);
    await dialog.findByRole("alert");
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    const again = within(await screen.findByRole("dialog"));
    expect(again.queryByRole("alert")).toBeNull();
    // The date check too: the last opening pressed Save, this one has not,
    // so a bad day is not yet a problem.
    fireEvent.change(again.getByLabelText("The day it ends"), {
      target: { value: "2020-01-01" },
    });
    expect(again.queryByRole("alert")).toBeNull();
    await save(again);
    expect(await again.findByRole("alert")).toHaveTextContent(
      "Choose today or a later day.",
    );
  });
});
