// @vitest-environment jsdom
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { json, mockApi, renderWithQuery } from "../../../../tests/helpers/query";
import { TeamMembers } from "./team-members";
import type { Role } from "@/server/auth/permissions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const initial = [
  { userId: "owner", email: "owner@example.test", name: "Owner", role: "OWNER" as Role },
  { userId: "admin", email: "admin@example.test", name: "Admin", role: "ADMIN" as Role },
  { userId: "member", email: "member@example.test", name: "Member", role: "MEMBER" as Role },
];
const base = "/api/organizations/org-a/members";
function setup(role: Role = "OWNER", currentUserId = "owner") {
  let members = [...initial];
  const api = mockApi({
    ["GET " + base]: () => json(200, { members }),
    ["POST " + base]: () => {
      members = [
        ...members,
        { userId: "new", email: "new@example.test", name: "New", role: "MEMBER" },
      ];
      return json(201, {});
    },
    ["PATCH " + base + "/member"]: () => {
      members = members.map((m) => (m.userId === "member" ? { ...m, role: "ADMIN" } : m));
      return json(200, {});
    },
    ["DELETE " + base + "/member"]: () => {
      members = members.filter((m) => m.userId !== "member");
      return new Response(null, { status: 204 });
    },
  });
  renderWithQuery(
    <TeamMembers
      organizationId="org-a"
      currentUserId={currentUserId}
      role={role}
      initialMembers={initial}
    />,
  );
  return { api, user: userEvent.setup() };
}

it("adds a registered user and refreshes the member list", async () => {
  const { api, user } = setup();
  await user.type(screen.getByLabelText("Email"), "new@example.test");
  await user.click(screen.getByRole("button", { name: "Add member" }));
  expect(await screen.findByText("Members (4)")).toBeTruthy();
  expect(api.calls).toContainEqual({
    method: "POST",
    url: base,
    body: { email: "new@example.test", role: "MEMBER" },
  });
});

it("updates a lower-ranked member through the existing role endpoint", async () => {
  const { api, user } = setup();
  await user.selectOptions(screen.getByLabelText("Role for member@example.test"), "ADMIN");
  const buttons = screen.getAllByRole("button", { name: "Save role" });
  await user.click(buttons[buttons.length - 1]);
  await screen.findByText("Role updated.");
  expect(api.calls).toContainEqual({
    method: "PATCH",
    url: base + "/member",
    body: { role: "ADMIN" },
  });
});

it("waits for confirmation before removing a member", async () => {
  const { api, user } = setup();
  await user.click(screen.getByRole("button", { name: "Remove member@example.test" }));
  expect(api.count("DELETE", base)).toBe(0);
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("button", { name: "Confirm removal" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Remove member@example.test" }));
  await user.click(screen.getByRole("button", { name: "Confirm removal" }));
  await waitFor(() => expect(screen.queryByText("member@example.test")).toBeNull());
  expect(api.count("DELETE", base + "/member")).toBe(1);
});

it("restricts admin controls to lower-ranked members and offers only Member assignments", () => {
  setup("ADMIN", "admin");
  expect(screen.queryByLabelText("Role for owner@example.test")).toBeNull();
  expect(screen.queryByLabelText("Role for admin@example.test")).toBeNull();
  expect(screen.getByLabelText("Role for member@example.test")).toBeTruthy();
  expect(screen.queryByRole("option", { name: "Admin" })).toBeNull();
});

it("shows members without management controls to a member", () => {
  setup("MEMBER", "member");
  expect(screen.getByText("Members (3)")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByLabelText("Email")).toBeNull();
});
