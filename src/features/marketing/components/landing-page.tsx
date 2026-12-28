"use client";

import { useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  Inbox,
  Layers,
  Mail,
  Menu,
  MessageSquare,
  ShieldCheck,
  Sparkles,
  Workflow,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const conversations = [
  {
    name: "Alex Morgan",
    initials: "AM",
    subject: "A quick delivery question",
    channel: "Email",
    message: "My order was dispatched yesterday. How long does standard delivery take?",
    answer: "Standard delivery takes 5–7 business days after dispatch.",
    source: "Shipping and delivery policy",
    color: "bg-amber-100 text-amber-900",
  },
  {
    name: "Jamie Chen",
    initials: "JC",
    subject: "Help with a refund",
    channel: "Web chat",
    message: "How long do I have to request a refund?",
    answer:
      "You can request a refund within 30 days of purchase. Contact support with your order number.",
    source: "Refund policy",
    color: "bg-sky-100 text-sky-900",
  },
  {
    name: "Sam Rivera",
    initials: "SR",
    subject: "Invoice attached",
    channel: "Portal",
    message: "Could someone help me check my payment status?",
    answer: "Our team can help check your payment after verifying your order details.",
    source: null,
    color: "bg-violet-100 text-violet-900",
  },
];

const features = [
  {
    icon: Inbox,
    title: "Every conversation, in context.",
    text: "Bring email, web chat and portal conversations into one inbox. Keep customer history, attachments and team ownership close at hand.",
    detail: "Pick up where you left off.",
  },
  {
    icon: BookOpen,
    title: "Answers from your knowledge.",
    text: "Turn published policies into searchable knowledge. Review AI reply suggestions with references to the articles behind them.",
    detail: "Your expertise, easier to find.",
  },
  {
    icon: Workflow,
    title: "Make the routine run itself.",
    text: "Build rules to tag customers, assign conversations and update priorities. Follow each execution to see what happened.",
    detail: "Clear rules. Visible results.",
  },
];

const questions = [
  {
    q: "What can I manage in Customer Ops?",
    a: "Manage customer records, email and chat conversations, a knowledge base, team roles and automation rules in a shared workspace.",
  },
  {
    q: "How does the AI use our articles?",
    a: "Published articles are indexed for search. When a relevant article is found, the assistant can draft a reply and show its sources. Your team reviews the suggestion in the inbox.",
  },
  {
    q: "Can I review incoming email first?",
    a: "Yes. The configured receiver places support messages in Held email for staff review. Authorized staff can inspect messages and supported attachments before converting them into conversations.",
  },
  {
    q: "Can different teams have their own workspace?",
    a: "Organizations have their own customers, conversations, knowledge and rules. Owner, admin and member roles control access to workspace actions.",
  },
  {
    q: "Can I send replies to customers?",
    a: "Sending requires a configured provider and verified sending address. The current demo supports inbound email and staff review. Outbound delivery depends on your workspace setup.",
  },
];

function Brand() {
  return (
    <Link
      href="/"
      className="inline-flex items-center gap-2.5 text-lg font-semibold tracking-tight"
    >
      <span className="grid size-9 place-items-center rounded-xl bg-[#153e39] text-[#c1e3a9]">
        <Layers aria-hidden className="size-5" />
      </span>
      Customer Ops<span className="sr-only"> home</span>
    </Link>
  );
}

function InboxPreview() {
  const [selected, setSelected] = useState(0);
  const [draft, setDraft] = useState(false);
  const item = conversations[selected];
  return (
    <section
      aria-label="Interactive inbox preview"
      className="overflow-hidden rounded-2xl border border-[#d9e3dc] bg-white shadow-[0_24px_80px_-35px_rgba(20,60,45,0.3)]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[#e9eee9] bg-[#fafbf9] px-4 py-3 text-[10px] text-[#74867b]">
        <span className="flex gap-1.5" aria-hidden>
          {[1, 2, 3].map((n) => (
            <span key={n} className="size-2 rounded-full bg-[#dce3d6]" />
          ))}
        </span>
        <span>Customer Ops / Inbox</span>
        <span>Sample workspace</span>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] sm:grid-cols-[minmax(150px,0.8fr)_minmax(0,1.3fr)]">
        <div className="min-w-0 border-b border-[#e9eee9] p-3 sm:border-r sm:border-b-0">
          <div className="mb-4 flex items-center justify-between px-2 pt-2 text-sm font-semibold">
            Inbox
            <Inbox aria-hidden className="size-4 text-[#74867b]" />
          </div>
          <div className="flex gap-2 overflow-x-auto sm:block sm:space-y-1">
            {conversations.map((example, index) => (
              <button
                type="button"
                key={example.name}
                aria-pressed={selected === index}
                onClick={() => {
                  setSelected(index);
                  setDraft(false);
                }}
                className={cn(
                  "w-full min-w-40 rounded-lg p-3 text-left transition-colors sm:min-w-0",
                  selected === index ? "bg-[#edf5ee] ring-1 ring-[#dbe9dc]" : "hover:bg-[#f6f8f4]",
                )}
              >
                <span className="mb-2 flex items-center gap-2">
                  <span
                    className={cn(
                      "grid size-7 shrink-0 place-items-center rounded-full text-[10px] font-semibold",
                      example.color,
                    )}
                  >
                    {example.initials}
                  </span>
                  <span className="text-xs font-semibold">{example.name}</span>
                </span>
                <span className="block truncate text-[11px] text-[#617467]">{example.subject}</span>
                <span className="mt-2 inline-flex items-center gap-1 text-[10px] text-[#74867b]">
                  <MessageSquare aria-hidden className="size-3" />
                  {example.channel}
                </span>
              </button>
            ))}
          </div>
        </div>
        <div className="flex min-w-0 flex-col">
          <div className="flex items-center justify-between gap-2 border-b border-[#e9eee9] px-5 py-4">
            <p className="truncate text-xs font-semibold">{item.subject}</p>
            <span className="rounded-full bg-[#edf5ee] px-2 py-1 text-[10px]">Open</span>
          </div>
          <div className="flex-1 space-y-5 p-5">
            <p className="rounded-xl rounded-tl-sm bg-[#f3f5f0] px-4 py-3 text-xs leading-6">
              {item.message}
            </p>
            <div className="space-y-3 rounded-xl border border-[#cfe3d2] bg-[#f6faf5] p-4">
              <p className="flex items-center gap-2 text-[11px] font-semibold">
                <Sparkles aria-hidden className="size-3.5 text-[#358064]" />
                AI suggested reply
              </p>
              <p className="text-xs leading-6 text-[#46604f]">{item.answer}</p>
              {item.source && (
                <p className="flex items-center gap-1.5 text-[10px] text-[#6a7e6e]">
                  <BookOpen aria-hidden className="size-3" />
                  {item.source}
                </p>
              )}
              <button
                type="button"
                onClick={() => setDraft(true)}
                className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#246a52] hover:underline"
              >
                {draft ? (
                  <>
                    <Check aria-hidden className="size-3.5" />
                    Added to sample draft
                  </>
                ) : (
                  <>
                    Use suggestion
                    <ArrowUpRight aria-hidden className="size-3.5" />
                  </>
                )}
              </button>
            </div>
          </div>
          <p
            aria-live="polite"
            className="m-4 mt-0 rounded-lg border border-[#e4eae1] px-3 py-3 text-[11px] leading-5 text-[#63755d]"
          >
            {draft ? item.answer : "Your reply starts here…"}
          </p>
        </div>
      </div>
    </section>
  );
}

export function LandingPage({ signedIn }: { signedIn: boolean }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const destination = signedIn ? "/dashboard" : "/sign-up";
  const cta = signedIn ? "Open workspace" : "Create your workspace";
  const ctaStyle =
    "inline-flex items-center justify-center gap-3 rounded-full bg-[#153e39] px-6 py-3 text-sm font-medium text-white transition-colors hover:bg-[#225449]";
  return (
    <div className="min-h-screen bg-[#f8f9f5] text-[#16382f] selection:bg-[#d7ebba]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-white focus:p-4"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-30 border-b border-[#e2e8dc]/80 bg-[#f8f9f5]/95 backdrop-blur">
        <div className="mx-auto flex h-20 max-w-7xl items-center justify-between gap-6 px-5 sm:px-8">
          <Brand />
          <nav
            aria-label="Main navigation"
            className="hidden items-center gap-8 text-sm text-[#53685b] md:flex"
          >
            <a href="#product" className="hover:text-[#153e39]">
              Product
            </a>
            <a href="#workflow" className="hover:text-[#153e39]">
              How it works
            </a>
            <a href="#questions" className="hover:text-[#153e39]">
              FAQs
            </a>
          </nav>
          <div className="hidden items-center gap-5 md:flex">
            {!signedIn && (
              <Link href="/sign-in" className="text-sm font-medium hover:underline">
                Sign in
              </Link>
            )}
            <Link href={destination} className={ctaStyle}>
              {signedIn ? "Open workspace" : "Get started"}
              <ArrowUpRight aria-hidden className="size-4" />
            </Link>
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="text-[#153e39] hover:bg-[#e9efdf] md:hidden"
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            aria-expanded={menuOpen}
            aria-controls="mobile-navigation"
            onClick={() => setMenuOpen(!menuOpen)}
          >
            {menuOpen ? <X /> : <Menu />}
          </Button>
        </div>
        {menuOpen && (
          <nav
            id="mobile-navigation"
            aria-label="Mobile navigation"
            className="flex flex-col gap-4 border-t border-[#e2e8dc] px-6 py-5 text-sm md:hidden"
          >
            {[
              ["Product", "#product"],
              ["How it works", "#workflow"],
              ["FAQs", "#questions"],
              [cta, destination],
              ...(!signedIn ? [["Sign in", "/sign-in"]] : []),
            ].map(([label, href]) => (
              <Link key={label} href={href} onClick={() => setMenuOpen(false)}>
                {label}
              </Link>
            ))}
          </nav>
        )}
      </header>
      <main id="main-content">
        <section className="mx-auto grid max-w-7xl items-center gap-12 px-5 pt-16 pb-14 sm:px-8 sm:pt-24 lg:grid-cols-[0.85fr_1.15fr] lg:gap-14 lg:pt-28 lg:pb-24">
          <div>
            <p className="mb-6 flex items-center gap-2 text-xs font-medium tracking-wide text-[#4c6c58]">
              <span className="size-1.5 rounded-full bg-[#6a9959]" />A shared workspace for customer
              support
            </p>
            <h1 className="max-w-xl text-5xl leading-[1.06] font-medium tracking-[-0.055em] sm:text-6xl xl:text-7xl">
              Less busywork.
              <br />
              More <span className="text-[#6d8a50]">human</span>
              <br className="hidden xl:block" /> support.
            </h1>
            <p className="mt-7 max-w-md text-base leading-8 text-[#647461]">
              Give every conversation the context it deserves. Bring your inbox, team knowledge and
              everyday workflows together—with AI to lend a hand.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-5">
              <Link href={destination} className={ctaStyle}>
                {cta}
                <ArrowRight aria-hidden className="size-4" />
              </Link>
              <a href="#product" className="text-sm font-medium underline-offset-4 hover:underline">
                Take a closer look
              </a>
            </div>
          </div>
          <div className="relative min-w-0">
            <div
              className="pointer-events-none absolute -inset-4 rounded-[3rem] bg-[#e8edda]/70 blur-2xl"
              aria-hidden
            />
            <div className="relative">
              <InboxPreview />
            </div>
            <p className="mt-5 text-center text-xs text-[#74836b]">
              Select a sample conversation and try an AI suggestion.
            </p>
          </div>
        </section>
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-5 border-y border-[#e1e7d9] px-5 py-6 text-sm sm:px-8">
          <p className="font-medium text-[#5b705b]">From the first message to the next step.</p>
          <div className="flex flex-wrap gap-x-7 gap-y-3 text-[#6d7d65]">
            <span className="flex items-center gap-2">
              <Mail aria-hidden className="size-4" />
              Email
            </span>
            <span className="flex items-center gap-2">
              <MessageSquare aria-hidden className="size-4" />
              Web chat
            </span>
            <span className="flex items-center gap-2">
              <Layers aria-hidden className="size-4" />
              Customer portal
            </span>
          </div>
        </div>
        <section
          id="product"
          className="mx-auto max-w-7xl scroll-mt-24 px-5 py-20 sm:px-8 lg:py-28"
        >
          <div className="mb-12 max-w-2xl">
            <p className="mb-4 text-xs font-semibold tracking-[0.15em] text-[#728260] uppercase">
              Made for the everyday
            </p>
            <h2 className="text-3xl leading-tight font-medium tracking-[-0.04em] sm:text-5xl">
              Everything your team needs.
              <br />
              Room to focus on what matters.
            </h2>
          </div>
          <div className="grid gap-5 md:grid-cols-3">
            {features.map(({ icon: Icon, title, text, detail }) => (
              <article
                key={title}
                className="flex flex-col rounded-2xl border border-[#e0e7d8] bg-[#fffefa] p-7 sm:p-8"
              >
                <span className="mb-8 grid size-11 place-items-center rounded-xl border border-[#dce7d1] bg-[#f0f5e8]">
                  <Icon aria-hidden className="size-5 text-[#52754e]" />
                </span>
                <h3 className="text-xl font-medium tracking-tight">{title}</h3>
                <p className="mt-4 flex-1 text-sm leading-7 text-[#6b7965]">{text}</p>
                <p className="mt-8 border-t border-[#e7ecdf] pt-5 text-xs font-medium text-[#56734e]">
                  {detail}
                </p>
              </article>
            ))}
          </div>
        </section>
        <section id="workflow" className="scroll-mt-20 bg-[#eaf0df]">
          <div className="mx-auto grid max-w-7xl gap-12 px-5 py-16 sm:px-8 lg:grid-cols-2 lg:gap-24 lg:py-24">
            <div>
              <p className="mb-5 text-xs font-semibold tracking-[0.15em] text-[#728260] uppercase">
                A calmer way to work
              </p>
              <h2 className="max-w-md text-4xl leading-tight font-medium tracking-[-0.045em] sm:text-5xl">
                Context in.
                <br />
                Clear next steps out.
              </h2>
              <p className="mt-6 max-w-md text-sm leading-7 text-[#65775b]">
                Keep your team’s judgment at the center. Review messages, consult your knowledge and
                decide what happens next.
              </p>
            </div>
            <div className="divide-y divide-[#ccd9be]">
              {[
                [
                  "Connect the conversation",
                  "Review incoming support messages and keep customer records in reach.",
                ],
                [
                  "Find the answer",
                  "Use published knowledge to guide a reply. Check the sources and make it your own.",
                ],
                [
                  "Move work forward",
                  "Assign a teammate, set a priority or let an automation handle the next action.",
                ],
              ].map(([title, text]) => (
                <div key={title} className="flex gap-5 py-6 first:pt-0 last:pb-0">
                  <span className="mt-1 grid size-7 shrink-0 place-items-center rounded-full bg-[#d6e4c8] text-[#41613a]">
                    <Check aria-hidden className="size-3.5" />
                  </span>
                  <div>
                    <h3 className="text-lg font-medium">{title}</h3>
                    <p className="mt-2 text-sm leading-7 text-[#65775b]">{text}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
        <section className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-6 border-b border-[#e1e7d9] px-5 py-12 sm:px-8 md:flex-row md:items-center">
          <div className="flex items-start gap-4">
            <ShieldCheck aria-hidden className="mt-1 size-6 shrink-0 text-[#63845b]" />
            <div>
              <h2 className="text-lg font-medium">Your workspace. Your team’s permissions.</h2>
              <p className="mt-2 max-w-xl text-sm leading-7 text-[#6b7965]">
                Organization-scoped data and role-based access keep workspace actions with the
                people responsible for them.
              </p>
            </div>
          </div>
          <Link
            href={destination}
            className="inline-flex shrink-0 items-center gap-2 text-sm font-medium hover:underline"
          >
            Explore your workspace
            <ArrowUpRight aria-hidden className="size-4" />
          </Link>
        </section>
        <section
          id="questions"
          className="mx-auto grid max-w-7xl scroll-mt-24 gap-10 px-5 py-20 sm:px-8 lg:grid-cols-[0.8fr_1.2fr] lg:gap-24"
        >
          <div>
            <p className="mb-4 text-xs font-semibold tracking-[0.15em] text-[#728260] uppercase">
              Good to know
            </p>
            <h2 className="text-4xl font-medium tracking-[-0.04em]">
              A few questions,
              <br />
              answered.
            </h2>
          </div>
          <div className="divide-y divide-[#dfe6d8]">
            {questions.map(({ q, a }) => (
              <details key={q} className="group py-5 first:pt-0">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-6 text-sm font-medium [&::-webkit-details-marker]:hidden">
                  {q}
                  <ChevronDown
                    aria-hidden
                    className="size-4 shrink-0 text-[#728260] transition-transform group-open:rotate-180"
                  />
                </summary>
                <p className="mt-4 max-w-xl pr-8 text-sm leading-7 text-[#6b7965]">{a}</p>
              </details>
            ))}
          </div>
        </section>
        <section className="mx-auto max-w-7xl px-5 pb-16 sm:px-8">
          <div className="flex flex-col items-center rounded-[2rem] bg-[#153e39] px-6 py-16 text-center text-white sm:py-20">
            <Layers aria-hidden className="mb-6 size-8 text-[#b8d69b]" />
            <h2 className="max-w-2xl text-4xl leading-tight font-medium tracking-[-0.04em] sm:text-5xl">
              Make space for better support.
            </h2>
            <p className="mt-5 max-w-md text-sm leading-7 text-[#bdd0c4]">
              Start with a shared workspace. Build the knowledge and workflows that work for your
              team.
            </p>
            <Link
              href={destination}
              className="mt-8 inline-flex items-center gap-3 rounded-full bg-[#d5e8b4] px-6 py-3.5 text-sm font-semibold text-[#193b2e] hover:bg-[#e1efc9]"
            >
              {cta}
              <ArrowRight aria-hidden className="size-4" />
            </Link>
          </div>
        </section>
      </main>
      <footer className="border-t border-[#e1e7d9]">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-6 px-5 py-8 sm:px-8">
          <Brand />
          <p className="text-xs text-[#74836b]">A shared home for customer conversations.</p>
          <div className="flex gap-5 text-xs text-[#63755d]">
            <a href="#product" className="hover:underline">
              Product
            </a>
            <a href="#questions" className="hover:underline">
              FAQs
            </a>
            <Link href={signedIn ? "/dashboard" : "/sign-in"} className="hover:underline">
              {signedIn ? "Dashboard" : "Sign in"}
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
