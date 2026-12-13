"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Modaler Dialog ohne Bibliothek: Wer ihn einhängt, hat ihn geöffnet (beim Schließen wird er ausgehängt).
 * Er liegt in einem Portal direkt unter `body`, sperrt alle anderen Kinder von `body` per `inert`, hält Tab im Dialog (Fokusfalle),
 * schließt mit Escape und gibt den Fokus an das vorherige Element zurück.
 */
export function Modal({ label, onClose, className, children }: { label: string; onClose: () => void; className?: string; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // Layout-Effekt: Der vorherige Fokus muss erfasst sein, bevor ein Kind (Suchfeld) den Fokus nimmt.
  useLayoutEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const locked: Element[] = [];
    for (const el of Array.from(document.body.children)) {
      if (el === root.current || el.hasAttribute("inert")) continue;
      el.setAttribute("inert", "");
      locked.push(el);
    }
    const focusables = (): HTMLElement[] => Array.from(dialog.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    if (!dialog.current?.contains(document.activeElement)) (focusables()[0] ?? dialog.current)?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close.current();
        return;
      }
      if (e.key !== "Tab") return;
      const items = focusables();
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) {
        e.preventDefault();
        return;
      }
      const active = document.activeElement;
      if (!dialog.current?.contains(active)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && (active === first || active === dialog.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      for (const el of locked) el.removeAttribute("inert");
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  return createPortal(
    <div ref={root} className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 px-4 pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && close.current()}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} className={className ?? "w-full max-w-xl rounded-lg border bg-card text-card-foreground shadow-lg"}>
        {children}
      </div>
    </div>,
    document.body,
  );
}
