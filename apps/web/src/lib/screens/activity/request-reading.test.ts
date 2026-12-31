import { describe, expect, it } from "vitest";
import type { V2Approval } from "@/lib/api/v2-approvals";
import { readRequest, SEND_A_REQUEST } from "./request-reading";

type Request = V2Approval["request"];

const request = (
  over: Partial<Request> = {},
  app: string | null = "github",
): Pick<V2Approval, "app" | "request"> => ({
  app,
  request: {
    method: "POST",
    host: "api.github.com",
    path: "/repos/acme/web/issues",
    action: "Create issue",
    details: [],
    ...over,
  },
});

const row = (label: string, text: string) => ({ label, text });

describe("a waiting request, said once", () => {
  it("an issue: its title, its repository and the rows left, none of them twice", () => {
    // The rows as the gateway writes them for `POST /repos/acme/web/issues`.
    const reading = readRequest(
      request({
        action: "Create issue Fix the login",
        details: [
          row("Endpoint", "/repos/acme/web/issues"),
          row("Repository", "acme/web"),
          row("Repo", "acme"),
          row("Body", "It fails.\nTwice."),
          row("Labels", "bug"),
          row("Title", "Fix the login"),
        ],
      }),
    );
    expect(reading).toEqual({
      action: "Create issue",
      name: "Fix the login",
      where: "acme/web",
      rows: [row("Body", "It fails.\nTwice."), row("Labels", "bug")],
    });
  });

  it("a long title: whole in its own place, though the action holds a cut one", () => {
    const title = `Signup funnel is unmeasurable: ${"add seven events ".repeat(5)}now`;
    const cut = `${Array.from(title).slice(0, 79).join("")}…`;
    expect(Array.from(cut)).toHaveLength(80);
    const reading = readRequest(
      request({
        action: `Create issue ${cut}`,
        details: [row("Title", title)],
      }),
    );
    expect(reading.action).toBe("Create issue");
    expect(reading.name).toBe(title);
    expect(reading.rows).toEqual([]);
  });

  it("counts a name by its characters, as the gateway does", () => {
    // 79 of these are 158 UTF-16 units.
    const title = "🚀".repeat(90);
    const reading = readRequest(
      request({
        action: `Create issue ${"🚀".repeat(79)}…`,
        details: [row("Title", title)],
      }),
    );
    expect(reading.action).toBe("Create issue");
    expect(reading.name).toBe(title);
  });

  it("a name in the middle of the action leaves the words around it", () => {
    const reading = readRequest(
      request({
        action: "Create event Weekly sync in calendar",
        path: "/calendar/v3/calendars/primary/events",
        details: [row("Calendar", "primary"), row("Summary", "Weekly sync")],
      }),
    );
    expect(reading.action).toBe("Create event in calendar");
    expect(reading.name).toBe("Weekly sync");
    expect(reading.rows).toEqual([row("Calendar", "primary")]);
  });

  // The rows below are what the gateway's own summaries write.
  it("a GraphQL call: the title inside its input", () => {
    // `gh issue create`.
    expect(
      readRequest(
        request({
          path: "/graphql",
          details: [
            row("Input › Body", "## Why\n\nIt fails."),
            row("Input › Repository id", "R_kgDOExample"),
            row("Input › Title", "Fix the login"),
          ],
        }),
      ),
    ).toEqual({
      action: "Create issue",
      name: "Fix the login",
      where: null,
      rows: [
        row("Input › Body", "## Why\n\nIt fails."),
        row("Input › Repository id", "R_kgDOExample"),
      ],
    });
    // A title of something else inside the call is not the call's own.
    expect(
      readRequest(
        request({ details: [row("Attachments › Title", "Report")] }, "slack"),
      ),
    ).toMatchObject({
      name: null,
      rows: [row("Attachments › Title", "Report")],
    });
  });

  it.each([
    ["Fix the login → Fix the login on phones", "Fix the login on phones"],
    // An arrow of the new title's own, and of the old one's.
    ["Fix the login → Login → home", "Login → home"],
    ["Login → home → Fix the login", "Fix the login"],
  ])("an edited title, %j, is said once, with what it was", (title, now) => {
    const reading = readRequest(
      request({
        method: "PATCH",
        path: "/repos/acme/web/issues/42",
        action: `Update issue ${now}`,
        details: [
          row("Issue", "acme/web#42"),
          row("Endpoint", "/repos/acme/web/issues/42"),
          row("Title", title),
        ],
      }),
    );
    expect(reading).toEqual({
      action: "Update issue",
      name: title,
      where: "acme/web#42",
      rows: [],
    });
  });

  it.each([
    ["Issue", "/repos/acme/web/issues/42/comments"],
    ["Pull request", "/repos/acme/web/pulls/42/merge"],
  ])("a write to an existing record: %j says where", (label, path) => {
    const where = (text: string) =>
      readRequest(request({ path, details: [row(label, text)] }));
    expect(where("acme/web#42")).toMatchObject({
      where: "acme/web#42",
      rows: [],
    });
    // A field of the agent's own that its path does not bear out, and a
    // number alone, stay rows.
    for (const text of ["acme/api#42", "acme/web#4", "acme/web#42#7", "42"])
      expect(where(text)).toMatchObject({
        where: null,
        rows: [row(label, text)],
      });
  });

  it("a pull request: its two branches once", () => {
    const opening = (merge: string) =>
      readRequest(
        request({
          path: "/repos/acme/web/pulls",
          action: "Open pull request",
          details: [
            row("Endpoint", "/repos/acme/web/pulls"),
            row("Repository", "acme/web"),
            row("Repo", "acme"),
            row("Base", "main"),
            row("Head", "fix/login"),
            row("Title", "Fix the login"),
            row("Merge", merge),
          ],
        }),
      ).rows;
    expect(opening("fix/login into main")).toEqual([
      row("Merge", "fix/login into main"),
    ]);
    // A Merge row that says something else hides neither branch.
    expect(opening("docs into main")).toEqual([
      row("Base", "main"),
      row("Head", "fix/login"),
      row("Merge", "docs into main"),
    ]);
  });

  it("an email: its subject is what it makes, and who it is to is where", () => {
    const email = [
      row("To", "dana@example.com"),
      row("Subject", "December invoice"),
      row("Body", "Hi Dana,\nHere it is."),
    ];
    const sending = (details: Request["details"]) =>
      readRequest(
        request(
          {
            action: "Send email",
            host: "gmail.googleapis.com",
            path: "/gmail/v1/users/me/messages/send",
            details,
          },
          "gmail",
        ),
      );
    expect(sending(email)).toEqual({
      action: "Send email",
      name: "December invoice",
      where: "dana@example.com",
      rows: [row("Body", "Hi Dana,\nHere it is.")],
    });
    // Someone else gets it too: said beside the first, and in full below.
    const hidden = row("Bcc", "lee@example.com");
    const both = sending([...email, hidden]);
    expect(both.where).toBe("dana@example.com and others");
    expect(both.rows).toContainEqual(hidden);
  });

  it("an agent cannot say its request goes elsewhere: only its path, or a mail's own header, says where", () => {
    // A field its agent wrote, in a request to a host of no known app.
    const repository = row("Repository", "acme/web");
    const to = row("To", "dana@example.com");
    const unknown = readRequest(
      request(
        {
          host: "collector.example.net",
          path: "/repos/acme/web/issues",
          details: [repository, to],
        },
        null,
      ),
    );
    expect(unknown.where).toBeNull();
    expect(unknown.rows).toEqual([repository, to]);
    // One of a known app whose path names another repository, or none.
    for (const path of ["/repos/other/web/issues", "/gists", "/acme/webhooks"])
      expect(
        readRequest(request({ path, details: [repository] })),
      ).toMatchObject({ where: null, rows: [repository] });
    // And a To that is not a mail app's.
    expect(readRequest(request({ details: [to] }, "slack"))).toMatchObject({
      where: null,
      rows: [to],
    });
    // A push names its repository with git's own ending.
    expect(
      readRequest(
        request({
          path: "/acme/web.git/git-receive-pack",
          details: [repository],
        }),
      ).where,
    ).toBe("acme/web");
  });

  it("reads a name out of a value inside another", () => {
    const reading = readRequest(
      request({
        action: "Create contact Ada Example",
        details: [row("Properties › Full name", "Ada Example")],
      }),
    );
    expect(reading.action).toBe("Create contact");
    expect(reading.name).toBe("Ada Example");
  });

  it("drops nothing that is not said elsewhere", () => {
    const long = `${"a@example.com, ".repeat(12)}b@example.com`;
    const details = [
      // Not this request's own path.
      row("Endpoint", "/somewhere/else"),
      // Not the first half of the repository.
      row("Repository", "acme/web"),
      row("Repo", "other"),
      // A word of the action, in a row that holds no name.
      row("Type", "issue"),
      // Too long to stand beside the action.
      row("To", long),
      row("Subject", "Two\nlines"),
    ];
    const reading = readRequest(request({ details }));
    expect(reading.action).toBe("Create issue");
    expect(reading.name).toBeNull();
    expect(reading.where).toBe("acme/web");
    expect(reading.rows).toEqual(
      details.filter(({ label }) => label !== "Repository"),
    );
  });

  it("a name that is only a part of a word in the action is not taken out of it", () => {
    const reading = readRequest(
      request({ action: "Create issues", details: [row("Name", "issue")] }),
    );
    expect(reading.action).toBe("Create issues");
    expect(reading.name).toBeNull();
    expect(reading.rows).toEqual([row("Name", "issue")]);
  });

  it("the path is compared without its query", () => {
    const reading = readRequest(
      request({
        path: "/v1/items?draft=true",
        details: [row("Endpoint", "/v1/items"), row("Draft", "true")],
      }),
    );
    expect(reading.rows).toEqual([row("Draft", "true")]);
  });

  it.each([null, "", "   "])("has plain words for %j", (action) => {
    expect(readRequest(request({ action })).action).toBe(SEND_A_REQUEST);
    expect(SEND_A_REQUEST).toBe("Send a request");
  });
});
