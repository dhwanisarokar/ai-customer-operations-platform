// @vitest-environment jsdom
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithQuery as render } from "../../../../tests/helpers/query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KnowledgeActions } from "./knowledge-actions";
import { KnowledgeDocumentForm } from "./knowledge-document-form";
import { KnowledgeDocumentView } from "./knowledge-document-view";
import type { KnowledgeDocumentResponse } from "../api/types";

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh, back: vi.fn() }) }));

const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  push.mockReset();
  refresh.mockReset();
  vi.unstubAllGlobals();
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("KnowledgeDocumentForm", () => {
  it("previews article text safely and preserves unsaved edits", async () => {
    const user = userEvent.setup();
    render(<KnowledgeDocumentForm mode="create" />);
    await user.type(screen.getByLabelText("Title"), "Shipping");
    await user.type(screen.getByLabelText("Content"), "<b>Three days</b>");
    await user.click(screen.getByRole("button", { name: "Preview content" }));
    expect(screen.getByRole("heading", { name: "Shipping" })).toBeInTheDocument();
    expect(screen.getByText("<b>Three days</b>")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Continue editing" }));
    expect(screen.getByLabelText("Content")).toHaveValue("<b>Three days</b>");
  });
  it("validates with the server schema and sends nothing when invalid", async () => {
    const user = userEvent.setup();
    render(<KnowledgeDocumentForm mode="create" />);
    await user.click(screen.getByRole("button", { name: "Create draft" }));
    expect(await screen.findByText("Title is required")).toBeInTheDocument();
    expect(screen.getByText("Content is required")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates a draft and opens it", async () => {
    fetchMock.mockResolvedValue(json(201, { document: { id: "d1" } }));
    const user = userEvent.setup();
    render(<KnowledgeDocumentForm mode="create" />);
    await user.type(screen.getByLabelText("Title"), "Refund policy");
    await user.type(screen.getByLabelText("Content"), "Refunds within 30 days.");
    await user.click(screen.getByRole("button", { name: "Create draft" }));

    await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard/knowledge/d1"));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/knowledge");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      title: "Refund policy",
      content: "Refunds within 30 days.",
    });
  });

  it("warns that saving a published document re-indexes it, and shows API failures without losing input", async () => {
    fetchMock.mockResolvedValue(
      json(502, {
        error: {
          code: "ai_unavailable",
          message: "The AI service is temporarily unavailable. Please try again.",
        },
      }),
    );
    const user = userEvent.setup();
    render(
      <KnowledgeDocumentForm
        mode="edit"
        documentId="d1"
        live
        initialValues={{ title: "Refunds", description: "", content: "Old" }}
      />,
    );
    expect(screen.getByRole("note")).toHaveTextContent("Updating a published article");
    await user.type(screen.getByLabelText("Content"), " plus more");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("temporarily unavailable");
    expect(screen.getByLabelText("Content")).toHaveValue("Old plus more");
    expect(fetchMock.mock.calls[0][0]).toBe("/api/knowledge/d1");
    expect(fetchMock.mock.calls[0][1].method).toBe("PATCH");
    expect(push).not.toHaveBeenCalled();
  });
});

it("opens an article as a preview and returns to preview after cancelling edits", async () => {
  const initial: KnowledgeDocumentResponse = {
    document: {
      id: "d1",
      title: "Refund policy",
      description: null,
      content: "Refunds within 30 days.",
      status: "DRAFT",
      contentVersion: 1,
      publishedAt: null,
      chunkCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      createdBy: null,
      updatedBy: null,
    },
  };
  fetchMock.mockResolvedValue(json(200, initial));
  const user = userEvent.setup();
  render(
    <KnowledgeDocumentView
      documentId="d1"
      initial={initial}
      can={{ editDraft: true, manage: true }}
    />,
  );
  expect(screen.getByText("Refunds within 30 days.")).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Edit article" }));
  await user.type(screen.getByLabelText("Content"), " Extra text.");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByText("Refunds within 30 days.")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Edit article" }));
  expect(screen.getByLabelText("Content")).toHaveValue("Refunds within 30 days.");
  expect(fetchMock.mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(false);
});

describe("KnowledgeActions", () => {
  it("offers publish and archive for a draft and calls the publish endpoint", async () => {
    fetchMock.mockResolvedValue(json(200, { document: {} }));
    const user = userEvent.setup();
    render(<KnowledgeActions documentId="d1" title="Refunds" status="DRAFT" />);
    expect(screen.queryByRole("button", { name: "Unpublish" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe("/api/knowledge/d1/publish");
    expect(fetchMock.mock.calls[0][1].method).toBe("POST");
  });

  it("offers unpublish for published and restore for archived documents", () => {
    const { rerender } = render(<KnowledgeActions documentId="d1" title="T" status="PUBLISHED" />);
    expect(screen.getByRole("button", { name: "Unpublish" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Publish" })).not.toBeInTheDocument();
    rerender(<KnowledgeActions documentId="d1" title="T" status="ARCHIVED" />);
    expect(screen.getByRole("button", { name: "Restore as draft" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Archive" })).not.toBeInTheDocument();
  });

  it("shows the safe error and keeps the buttons usable when publishing fails", async () => {
    fetchMock.mockResolvedValue(
      json(502, {
        error: {
          code: "ai_embedding_failed",
          message: "Could not generate embeddings. Please try again.",
        },
      }),
    );
    const user = userEvent.setup();
    render(<KnowledgeActions documentId="d1" title="T" status="DRAFT" />);
    await user.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not generate embeddings");
    expect(screen.getByRole("button", { name: "Publish" })).toBeEnabled();
  });
});
