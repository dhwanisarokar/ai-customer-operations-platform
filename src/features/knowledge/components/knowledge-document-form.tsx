"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent } from "@/components/ui/card";
import { Eye, FilePenLine, Info, LoaderCircle, Save } from "lucide-react";
import { ApiError, type FieldErrors } from "@/lib/api-client";
import type { KnowledgeFormValues } from "../api/types";
import { useCreateKnowledgeDocument, useUpdateKnowledgeDocument } from "../hooks/mutations";
import {
  createDocumentSchema,
  MAX_CONTENT_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
} from "../schemas";

type Values = KnowledgeFormValues;

type Props = (
  | { mode: "create"; initialValues?: undefined; documentId?: undefined; live?: undefined }
  | {
      mode: "edit";
      initialValues: Values;
      documentId: string;
      /** True when saving re-indexes the document (it is published). */
      live: boolean;
    }
) & { onSaved?: () => void; onCancel?: () => void };

/** One form for creating and editing. Saving live content re-embeds it, which can take a moment. */
export function KnowledgeDocumentForm({
  mode,
  initialValues,
  documentId,
  live,
  onSaved,
  onCancel,
}: Props) {
  const router = useRouter();
  const [values, setValues] = useState<Values>(
    initialValues ?? { title: "", description: "", content: "" },
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [preview, setPreview] = useState(false);
  const create = useCreateKnowledgeDocument();
  const update = useUpdateKnowledgeDocument(documentId ?? "");
  const busy = create.isPending || update.isPending;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);

    const parsed = createDocumentSchema.safeParse(values);
    if (!parsed.success) {
      const next: FieldErrors = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? "");
        if (key && !next[key]) next[key] = issue.message;
      }
      setErrors(next);
      return;
    }
    setErrors({});
    try {
      const targetId =
        mode === "create"
          ? (await create.mutateAsync(values)).document.id
          : (await update.mutateAsync(values), documentId);
      if (onSaved) onSaved();
      else router.push(`/dashboard/knowledge/${targetId}`);
    } catch (error) {
      if (error instanceof ApiError) setErrors(error.fieldErrors);
      setFormError(
        error instanceof Error ? error.message : "Something went wrong. Please try again.",
      );
    }
  }

  const set = (key: keyof Values) => (value: string) =>
    setValues((current) => ({ ...current, [key]: value }));

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
      {formError ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{formError}</AlertDescription>
        </Alert>
      ) : null}

      <fieldset disabled={busy} className="space-y-5">
        <Field id="kb-title" label="Title" error={errors.title}>
          <Input
            id="kb-title"
            value={values.title}
            onChange={(event) => set("title")(event.target.value)}
            maxLength={MAX_TITLE_LENGTH}
            placeholder="For example, shipping and delivery"
            aria-invalid={errors.title ? true : undefined}
            aria-describedby={errors.title ? "kb-title-error" : undefined}
          />
        </Field>

        <Field id="kb-description" label="Description (optional)" error={errors.description}>
          <Input
            id="kb-description"
            value={values.description}
            onChange={(event) => set("description")(event.target.value)}
            maxLength={MAX_DESCRIPTION_LENGTH}
            placeholder="A short description to help your team find this article"
            aria-describedby={errors.description ? "kb-description-error" : undefined}
          />
        </Field>

        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium">Article</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-pressed={preview}
            onClick={() => setPreview(!preview)}
          >
            {preview ? <FilePenLine aria-hidden /> : <Eye aria-hidden />}
            {preview ? "Continue editing" : "Preview content"}
          </Button>
        </div>
        {preview ? (
          <Card>
            <CardContent className="space-y-3">
              <h2 className="text-xl font-semibold break-words">
                {values.title || "Untitled document"}
              </h2>
              {values.description && (
                <p className="text-muted-foreground text-sm break-words">{values.description}</p>
              )}
              <p className="text-sm leading-7 break-words whitespace-pre-wrap">
                {values.content || "Add content to preview your article."}
              </p>
            </CardContent>
          </Card>
        ) : (
          <Field id="kb-content" label="Content" error={errors.content}>
            <Textarea
              id="kb-content"
              value={values.content}
              onChange={(event) => set("content")(event.target.value)}
              rows={16}
              maxLength={MAX_CONTENT_LENGTH}
              className="min-h-80 text-sm leading-7"
              placeholder="Write clear answers, policies and steps your support team can rely on."
              aria-invalid={errors.content ? true : undefined}
              aria-describedby={errors.content ? "kb-content-error" : undefined}
            />
            <p className="text-muted-foreground text-xs">
              {values.content.length.toLocaleString()} / {MAX_CONTENT_LENGTH.toLocaleString()}{" "}
              characters.
            </p>
          </Field>
        )}
        {preview && errors.content && (
          <p role="alert" className="text-destructive text-sm">
            {errors.content}
          </p>
        )}

        {live ? (
          <Alert role="note" className="bg-muted/40">
            <Info aria-hidden />
            <AlertTitle>Updating a published article</AlertTitle>
            <AlertDescription>
              Saving refreshes the AI search index and may take a few seconds. Your current
              published version stays available if the update fails.
            </AlertDescription>
          </Alert>
        ) : null}
      </fieldset>

      <div className="flex flex-wrap gap-2 border-t pt-4">
        <Button type="submit" disabled={busy}>
          {busy ? <LoaderCircle aria-hidden className="animate-spin" /> : <Save aria-hidden />}
          {busy
            ? live
              ? "Saving and indexing..."
              : "Saving..."
            : mode === "create"
              ? "Create draft"
              : "Save changes"}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => (onCancel ? onCancel() : router.back())}
          disabled={busy}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

function Field({
  id,
  label,
  error,
  children,
}: {
  id: string;
  label: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-destructive text-sm">
          {error}
        </p>
      ) : null}
    </div>
  );
}
