import Link from "next/link";
import { notFound } from "next/navigation";
import { HeldReview } from "@/features/email/components/held-review";
import { requirePageContext } from "@/server/auth/page-context";

export default async function HeldPage() {
  const ctx = await requirePageContext();
  if (!ctx.can("manage_email")) notFound();
  return (
    <main className="mx-auto max-w-6xl space-y-5 px-5 py-8">
      <Link href="/dashboard/inbox" className="text-sm underline">
        Back to inbox
      </Link>
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Held email</h1>
        <p className="text-muted-foreground text-sm">
          Check the sender and message before adding anything to the inbox. Oldest messages appear
          first.
        </p>
      </header>
      <HeldReview key={ctx.organization.id} />
    </main>
  );
}
