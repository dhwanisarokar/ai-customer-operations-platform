"use client";

import { useMutation } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetchJson } from "@/lib/api-client";
import type { HeldAiReview } from "@/server/email/held-ai";

export function HeldAiReviewPanel({ id }: { id: string }) {
  const analysis = useMutation({
    mutationFn: () =>
      fetchJson<{ review: HeldAiReview }>("/api/email-held/" + id + "/analyze", { method: "POST" }),
  });
  const review = analysis.data?.review;
  return (
    <section aria-label="AI email review" className="space-y-3 rounded-lg border p-4">
      <Button
        variant="outline"
        size="sm"
        disabled={analysis.isPending}
        onClick={() => analysis.mutate()}
      >
        <Sparkles aria-hidden />
        {analysis.isPending ? "Analyzing email…" : review ? "Analyze again" : "Analyze with AI"}
      </Button>
      <p className="text-muted-foreground text-xs">
        Sends the email text to the configured AI provider. Review suggestions and verify the sender
        before applying any action.
      </p>
      {analysis.error && (
        <p role="alert" className="text-destructive">
          {analysis.error.message}
        </p>
      )}
      {review && (
        <div role="status" className="space-y-3 [overflow-wrap:anywhere]">
          <p className="whitespace-pre-wrap">{review.summary}</p>
          <dl className="space-y-2">
            <div>
              <dt className="font-medium">Category</dt>
              <dd>{review.category.toLowerCase()}</dd>
            </div>
            <div>
              <dt className="font-medium">Suggested classification</dt>
              <dd>{review.classification.toLowerCase()}</dd>
            </div>
            <div>
              <dt className="font-medium">Reason</dt>
              <dd>{review.reason}</dd>
            </div>
            <div>
              <dt className="font-medium">Suggested next step</dt>
              <dd>{review.nextStep}</dd>
            </div>
          </dl>
        </div>
      )}
    </section>
  );
}
