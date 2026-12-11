import { describe, expect, it } from "vitest";
import { sessionsTableActions } from "./sessions-table-head";

const LIVE = { status: "live" } as const;
const PAUSED = { status: "paused" } as const;
const ENDED = { status: "ended" } as const;

describe("the sessions table's last column", () => {
  it("is Start again wherever the list can start a session again, on either tab, loaded or not", () => {
    for (const state of ["all", "live"] as const) {
      expect(sessionsTableActions({ canStartAgain: true, state })).toBe(
        "startAgain",
      );
      expect(
        sessionsTableActions({
          canStartAgain: true,
          state,
          sessions: [LIVE, ENDED],
        }),
      ).toBe("startAgain");
    }
  });

  it("is a live row's menu on Active sessions, before any row is in", () => {
    expect(sessionsTableActions({ canStartAgain: false, state: "live" })).toBe(
      "menu",
    );
  });

  it("is a menu on All sessions once a row is live or paused", () => {
    for (const row of [LIVE, PAUSED])
      expect(
        sessionsTableActions({
          canStartAgain: false,
          state: "all",
          sessions: [ENDED, row],
        }),
      ).toBe("menu");
  });

  it("is not there on All sessions of a list that cannot start again, while it loads or with every row over", () => {
    expect(sessionsTableActions({ canStartAgain: false, state: "all" })).toBe(
      "none",
    );
    expect(
      sessionsTableActions({
        canStartAgain: false,
        state: "all",
        sessions: [ENDED],
      }),
    ).toBe("none");
  });
});
