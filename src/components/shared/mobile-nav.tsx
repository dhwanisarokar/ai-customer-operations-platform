"use client";
import { Menu, X } from "lucide-react";
import { useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DashboardNav } from "./dashboard-nav";

export function MobileNav({ children }: { children: ReactNode }) {
  const panel = useRef<HTMLDialogElement>(null);
  return (
    <>
      <Button
        size="icon"
        variant="ghost"
        aria-label="Open menu"
        aria-haspopup="dialog"
        onClick={() => panel.current?.showModal()}
      >
        <Menu />
      </Button>
      <dialog
        ref={panel}
        aria-label="Workspace navigation"
        onClick={(e) => {
          if (e.target === e.currentTarget) panel.current?.close();
        }}
        className="m-0 h-dvh max-h-none w-72 max-w-[90vw] bg-[#103835] text-white backdrop:bg-black/40"
      >
        <div className="flex min-h-full flex-col">
          <div className="flex items-center justify-between px-5 py-4">
            <span className="font-semibold">Customer Ops</span>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Close menu"
              onClick={() => panel.current?.close()}
            >
              <X />
            </Button>
          </div>
          <DashboardNav onNavigate={() => panel.current?.close()} />
          {children}
        </div>
      </dialog>
    </>
  );
}
