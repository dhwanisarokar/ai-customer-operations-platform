"use client";

import { SignIn, SignUp } from "@clerk/nextjs";
import { BookOpen, Inbox, Layers, Workflow } from "lucide-react";
import Link from "next/link";
import type { ComponentProps } from "react";
import { Skeleton } from "@/components/ui/skeleton";

const appearance = {
  variables: {
    colorPrimary: "#167b77",
    colorBackground: "var(--card)",
    colorForeground: "var(--foreground)",
    colorMutedForeground: "var(--muted-foreground)",
    colorInput: "var(--background)",
    colorInputForeground: "var(--foreground)",
    colorDanger: "var(--destructive)",
    borderRadius: "0.75rem",
    fontFamily: "var(--font-geist-sans), sans-serif",
  },
  elements: {
    rootBox: { width: "100%", maxWidth: "100%", minWidth: 0 },
    cardBox: {
      width: "100%",
      maxWidth: "100%",
      minWidth: 0,
      boxShadow: "none",
      border: "none",
      overflow: "visible",
    },
    card: {
      width: "100%",
      maxWidth: "100%",
      minWidth: 0,
      padding: 0,
      background: "transparent",
      boxShadow: "none",
      border: "none",
      overflow: "visible",
    },
    headerTitle: "text-2xl font-semibold tracking-tight",
    headerSubtitle: "text-sm",
    formButtonPrimary: "min-h-11 rounded-lg text-sm font-medium shadow-none",
    formFieldInput: "min-h-11 rounded-lg shadow-none",
    socialButtonsBlockButton: {
      minHeight: "48px",
      padding: "12px 16px",
      borderRadius: "0.75rem",
      backgroundColor: "var(--secondary)",
      color: "var(--foreground)",
      border: "1px solid var(--border)",
      boxShadow: "none",
      position: "relative",
      overflow: "visible",
      transition: "background-color 150ms, border-color 150ms",
      "&:hover": { backgroundColor: "var(--accent)", borderColor: "var(--ring)" },
      "&:focus-visible": { outline: "2px solid #167b77", outlineOffset: "3px" },
    },
    socialButtonsBlockButtonText: { color: "var(--foreground)", fontSize: "14px", fontWeight: 500 },
    lastAuthenticationStrategyBadge: {
      position: "absolute",
      top: "0px",
      right: "6px",
      left: "auto",
      maxWidth: "none",
      whiteSpace: "nowrap",
      padding: "2px 7px",
      fontSize: "10px",
      lineHeight: "16px",
      color: "var(--muted-foreground)",
      backgroundColor: "var(--card)",
      border: "1px solid var(--border)",
      borderRadius: "6px",
      boxShadow: "none",
    },
    footer: "rounded-b-xl",
  },
} satisfies NonNullable<ComponentProps<typeof SignIn>["appearance"]>;

const features = [
  { icon: Inbox, title: "One inbox", description: "Keep customer conversations together." },
  {
    icon: BookOpen,
    title: "Shared knowledge",
    description: "Give your team answers they can trust.",
  },
  {
    icon: Workflow,
    title: "Less repetitive work",
    description: "Let rules handle the routine follow-up.",
  },
];

function AuthFormLoading({ signIn }: { signIn: boolean }) {
  return (
    <div role="status" aria-live="polite" className="space-y-6 py-3">
      <div className="space-y-2 text-center">
        <p className="text-lg font-semibold">{signIn ? "Welcome back" : "Create an account"}</p>
        <p className="text-muted-foreground text-sm">Loading secure sign-in…</p>
      </div>
      <div aria-hidden="true" className="space-y-5">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="mx-auto h-3 w-12" />
        <div className="space-y-2">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-11 w-full" />
        </div>
        <Skeleton className="h-11 w-full" />
      </div>
    </div>
  );
}

export function AuthScreen({ mode }: { mode: "sign-in" | "sign-up" }) {
  const signIn = mode === "sign-in";
  return (
    <main className="bg-background grid h-dvh min-h-0 overflow-hidden lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
      <aside
        aria-label="About Customer Ops"
        tabIndex={0}
        className="relative hidden min-h-0 flex-col gap-5 overflow-y-auto overscroll-contain bg-teal-950 px-10 py-6 text-teal-50 focus-visible:outline-2 focus-visible:outline-offset-[-4px] focus-visible:outline-teal-300 lg:flex xl:px-16"
      >
        <Link
          href="/"
          className="flex w-fit shrink-0 items-center gap-3 font-semibold tracking-tight"
        >
          <span className="flex size-9 items-center justify-center rounded-xl border border-teal-300/25 bg-teal-900">
            <Layers aria-hidden className="size-5" />
          </span>
          Customer Ops
        </Link>
        <div className="my-auto max-w-md shrink-0 space-y-7">
          <div className="space-y-5">
            <h1 className="text-4xl leading-tight font-medium tracking-tight xl:text-[2.75rem]">
              A little clarity for every customer conversation.
            </h1>
            <p className="max-w-sm text-base leading-7 text-teal-100/75">
              Bring your inbox, knowledge and workflows into one workspace.
            </p>
          </div>
          <ul className="space-y-4">
            {features.map(({ icon: Icon, title, description }) => (
              <li key={title} className="flex gap-4">
                <Icon aria-hidden className="mt-1 size-5 shrink-0 text-teal-300" />
                <div>
                  <p className="text-sm font-medium">{title}</p>
                  <p className="mt-1 text-sm leading-6 text-teal-100/65">{description}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <p className="shrink-0 text-xs text-teal-100/55">AI Customer Operations Platform</p>
      </aside>

      <section
        aria-label={signIn ? "Sign in" : "Create account"}
        className="flex min-h-0 min-w-0 flex-col overflow-y-auto overscroll-contain px-4 py-4 sm:px-8"
      >
        <Link
          href="/"
          className="mb-3 flex w-fit shrink-0 items-center gap-2 text-sm font-semibold lg:hidden"
        >
          <Layers aria-hidden className="text-primary size-5" />
          Customer Ops
        </Link>
        <div className="mx-auto my-auto w-full max-w-[26rem] shrink-0 py-1">
          <div className="bg-card rounded-2xl border p-5 shadow-sm sm:p-6">
            {signIn ? (
              <SignIn
                appearance={appearance}
                routing="path"
                path="/sign-in"
                signUpUrl="/sign-up"
                fallback={<AuthFormLoading signIn />}
              />
            ) : (
              <SignUp
                appearance={appearance}
                routing="path"
                path="/sign-up"
                signInUrl="/sign-in"
                fallback={<AuthFormLoading signIn={false} />}
              />
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
