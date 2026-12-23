import { useMutation, useQueryClient } from "@tanstack/react-query";
import { fetchJson } from "@/lib/api-client";
import { automationsKeys } from "@/lib/query/query-keys";
import { useOrganizationScope } from "@/lib/query/query-provider";
import type {
  AutomationFormValues,
  AutomationResponse,
  AutomationListResponse,
} from "../api/types";

/*
 * Definitions use validated server responses. Enable/disable updates immediately,
 * restores the previous state on failure, and reconciles with the server.
 */

function useRefresh() {
  const queryClient = useQueryClient();
  const org = useOrganizationScope();
  return (id?: string) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: automationsKeys.lists(org) }),
      ...(id ? [queryClient.invalidateQueries({ queryKey: automationsKeys.detail(org, id) })] : []),
    ]);
}

export function useCreateAutomation() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (values: AutomationFormValues) =>
      fetchJson<AutomationResponse>("/api/automations", { method: "POST", body: values }),
    onSuccess: (data) => refresh(data.automation.id),
  });
}

export function useUpdateAutomation(id: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (values: AutomationFormValues) =>
      fetchJson<AutomationResponse>(`/api/automations/${id}`, { method: "PATCH", body: values }),
    onSuccess: () => refresh(id),
  });
}

export function useSetAutomationEnabled() {
  const refresh = useRefresh();
  const client = useQueryClient();
  const org = useOrganizationScope();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      fetchJson<AutomationResponse>(`/api/automations/${id}/${enabled ? "enable" : "disable"}`, {
        method: "POST",
      }),
    onMutate: async ({ id, enabled }) => {
      const lists = automationsKeys.lists(org);
      const detail = automationsKeys.detail(org, id);
      await Promise.all([
        client.cancelQueries({ queryKey: lists }),
        client.cancelQueries({ queryKey: detail }),
      ]);
      const previousLists = client.getQueriesData<AutomationListResponse>({ queryKey: lists });
      const previousDetail = client.getQueryData<AutomationResponse>(detail);
      client.setQueriesData<AutomationListResponse>(
        { queryKey: lists },
        (data) =>
          data && {
            ...data,
            items: data.items.map((item) => (item.id === id ? { ...item, enabled } : item)),
          },
      );
      client.setQueryData<AutomationResponse>(
        detail,
        (data) =>
          data && {
            ...data,
            automation: { ...data.automation, enabled },
          },
      );
      return { previousLists, previousDetail };
    },
    onError: (_error, { id }, context) => {
      for (const [key, previous] of context?.previousLists ?? []) {
        const original = previous?.items.find((item) => item.id === id);
        if (original)
          client.setQueryData<AutomationListResponse>(
            key,
            (data) =>
              data && {
                ...data,
                items: data.items.map((item) =>
                  item.id === id ? { ...item, enabled: original.enabled } : item,
                ),
              },
          );
      }
      if (context?.previousDetail)
        client.setQueryData<AutomationResponse>(
          automationsKeys.detail(org, id),
          (data) =>
            data && {
              ...data,
              automation: {
                ...data.automation,
                enabled: context.previousDetail!.automation.enabled,
              },
            },
        );
    },
    onSettled: (_data, _error, { id }) => refresh(id),
  });
}

export function useDeleteAutomation() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) => fetchJson<null>(`/api/automations/${id}`, { method: "DELETE" }),
    onSuccess: () => refresh(),
  });
}
