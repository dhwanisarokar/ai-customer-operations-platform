// @vitest-environment jsdom
import { afterEach, it, expect } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import { conversation, conversationList } from "../../../../tests/helpers/fixtures";
import { renderWithQuery } from "../../../../tests/helpers/query";
import { parseInboxParams } from "../inbox-params";
import { conversationsListUrl } from "../api/requests";
import { ConversationListView } from "./conversation-list-view";
import { ConversationList } from "./conversation-list";

afterEach(cleanup);

it("keeps search and view when leaving an empty channel and resets page and selection", () => {
  const query = parseInboxParams({ view: "mine", q: "bill", channel: "EMAIL", page: "2" }).query;
  expect(conversationsListUrl(query)).toContain("channel=EMAIL");
  renderWithQuery(
    <ConversationListView
      query={query}
      current={{
        view: "mine",
        q: "bill",
        page: 2,
        channel: "EMAIL",
        c: "previous",
        customer: null,
      }}
      canCreate={false}
      initialData={{
        ...conversationList([]),
        channelCounts: { EMAIL: 0, WEB_CHAT: 35, PORTAL: 1, IN_APP: 2 },
      }}
    />,
  );
  const nav = within(screen.getByRole("navigation", { name: "Conversation channels" }));
  expect(nav.getByRole("link", { name: "Email 0" }).getAttribute("aria-current")).toBe("page");
  expect(nav.getByRole("link", { name: "All 38" }).getAttribute("href")).toBe(
    "/dashboard/inbox?view=mine&q=bill",
  );
  expect(nav.getByRole("link", { name: "Web chat 35" }).getAttribute("href")).toBe(
    "/dashboard/inbox?view=mine&channel=WEB_CHAT&q=bill",
  );
  expect(screen.getByText("No conversations match your filters")).toBeTruthy();
});

it("shows channel and handling separately and prioritizes a handoff request", () => {
  renderWithQuery(
    <ConversationList
      conversations={[
        conversation({ channel: "EMAIL" }),
        conversation({ id: "c2", channel: "WEB_CHAT", handlingMode: "AI" }),
        conversation({ id: "c3", channel: "PORTAL", humanRequestedAt: "2026-01-01T10:00:00Z" }),
        conversation({ id: "c4", channel: "IN_APP" }),
      ]}
      selectedId={null}
      hrefFor={(id) => "/" + id}
    />,
  );
  const rows = screen.getAllByRole("link").map((row) => within(row));
  expect(rows[0].getByText("Email")).toBeTruthy();
  expect(rows[0].getByText("Human handling")).toBeTruthy();
  expect(rows[1].getByText("Web chat")).toBeTruthy();
  expect(rows[1].getByText("AI handling")).toBeTruthy();
  expect(rows[2].getByText("Wants a person")).toBeTruthy();
  expect(rows[2].queryByText("Human handling")).toBeNull();
  expect(rows[3].getByText("In-app")).toBeTruthy();
});

it("ignores unsupported channels without losing other filters", () => {
  const { query } = parseInboxParams({ channel: "AI", q: "invoice", view: "urgent" });
  expect(query.channel).toBeUndefined();
  expect(query.priority).toEqual(["URGENT"]);
  expect(query.q).toBe("invoice");
});
