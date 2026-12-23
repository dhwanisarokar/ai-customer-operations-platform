"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/shared/native-select";
import { fetchJson } from "@/lib/api-client";
import { membersKeys } from "@/lib/query/query-keys";
import { hasPermission, outranks, canAssignRole, type Role } from "@/server/auth/permissions";

type Member = { userId: string; name: string | null; email: string; role: Role };
type Props = {
  organizationId: string;
  currentUserId: string;
  role: Role;
  initialMembers: Member[];
};
type Action =
  | { kind: "add"; email: string; role: "ADMIN" | "MEMBER" }
  | { kind: "role"; userId: string; role: "ADMIN" | "MEMBER" }
  | { kind: "remove"; userId: string };

export function TeamMembers({ organizationId, currentUserId, role, initialMembers }: Props) {
  const base = "/api/organizations/" + organizationId + "/members";
  const client = useQueryClient();
  const [email, setEmail] = useState("");
  const [newRole, setNewRole] = useState<"ADMIN" | "MEMBER">("MEMBER");
  const [notice, setNotice] = useState("");
  const list = useQuery({
    queryKey: membersKeys.list(organizationId),
    queryFn: ({ signal }) => fetchJson<{ members: Member[] }>(base, { signal }),
    initialData: { members: initialMembers },
  });
  const change = useMutation({
    mutationFn: (action: Action) =>
      action.kind === "add"
        ? fetchJson(base, { method: "POST", body: { email: action.email, role: action.role } })
        : fetchJson(base + "/" + action.userId, {
            method: action.kind === "remove" ? "DELETE" : "PATCH",
            ...(action.kind === "role" ? { body: { role: action.role } } : {}),
          }),
    onMutate: () => setNotice(""),
    onSuccess: async (_result, action) => {
      if (action.kind === "add") setEmail("");
      setNotice(
        action.kind === "add"
          ? "Member added."
          : action.kind === "remove"
            ? "Member removed."
            : "Role updated.",
      );
      await client.invalidateQueries({ queryKey: membersKeys.list(organizationId) });
    },
  });
  const canManage = hasPermission(role, "manage_members");
  function add(event: FormEvent) {
    event.preventDefault();
    change.mutate({ kind: "add", email: email.trim(), role: newRole });
  }
  return (
    <section className="bg-card space-y-4 rounded-xl border p-5" aria-label="Team members">
      <h2 className="font-semibold">Members ({list.data.members.length})</h2>
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {(change.error || list.error) && (
        <p role="alert" className="text-destructive text-sm">
          {(change.error || list.error)?.message}
        </p>
      )}
      <ul className="divide-y">
        {list.data.members.map((member) => (
          <MemberRow
            key={member.userId + member.role}
            member={member}
            own={member.userId === currentUserId}
            role={role}
            busy={change.isPending}
            canManage={canManage}
            onAction={(action) => change.mutate(action)}
          />
        ))}
      </ul>
      {canManage && (
        <form onSubmit={add} className="space-y-3 border-t pt-4">
          <h3 className="font-medium">Add a registered user</h3>
          <p className="text-muted-foreground text-sm">
            The user must sign in to the platform first. Enter their account email.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="min-w-0 flex-1 space-y-1 text-sm">
              Email
              <Input
                type="email"
                required
                maxLength={254}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            <label className="space-y-1 text-sm">
              Role
              <NativeSelect
                value={newRole}
                onChange={(e) => setNewRole(e.target.value as typeof newRole)}
              >
                <option value="MEMBER">Member</option>
                {canAssignRole(role, "ADMIN") && <option value="ADMIN">Admin</option>}
              </NativeSelect>
            </label>
            <Button type="submit" disabled={change.isPending}>
              {change.isPending ? "Saving…" : "Add member"}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

function MemberRow({
  member,
  own,
  role,
  busy,
  canManage,
  onAction,
}: {
  member: Member;
  own: boolean;
  role: Role;
  busy: boolean;
  canManage: boolean;
  onAction: (action: Action) => void;
}) {
  const [selection, setSelection] = useState<"ADMIN" | "MEMBER">(
    member.role === "ADMIN" ? "ADMIN" : "MEMBER",
  );
  const [confirm, setConfirm] = useState(false);
  const editable = canManage && !own && outranks(role, member.role);
  return (
    <li className="space-y-3 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 text-sm break-words">
          <p className="font-medium">
            {member.name || member.email}
            {own && " (you)"}
          </p>
          {member.name && <p className="text-muted-foreground">{member.email}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="bg-muted rounded-md px-2 py-1 text-xs capitalize">
            {member.role.toLowerCase()}
          </span>
          {editable && (
            <>
              <NativeSelect
                aria-label={"Role for " + member.email}
                value={selection}
                disabled={busy}
                onChange={(e) => setSelection(e.target.value as typeof selection)}
              >
                <option value="MEMBER">Member</option>
                {canAssignRole(role, "ADMIN") && <option value="ADMIN">Admin</option>}
              </NativeSelect>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || selection === member.role}
                onClick={() => onAction({ kind: "role", userId: member.userId, role: selection })}
              >
                Save role
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => setConfirm(true)}
                aria-label={"Remove " + member.email}
              >
                Remove
              </Button>
            </>
          )}
        </div>
      </div>
      {confirm && (
        <div
          role="group"
          aria-label={"Confirm removal of " + member.email}
          className="space-y-2 rounded-lg border p-3 text-sm"
        >
          <p>
            Remove {member.email} from this organization? Their assigned conversations will become
            unassigned.
          </p>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => onAction({ kind: "remove", userId: member.userId })}
            >
              Confirm removal
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}
