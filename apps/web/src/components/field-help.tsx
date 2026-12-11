"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/i18n/provider";

/** Id des Tooltips zu einem Feld: `aria-describedby={helpId(feldId)}` am Feld, `id={helpId(feldId)}` an `FieldHelp`. */
export const helpId = (fieldId: string): string => `${fieldId}-help`;

/**
 * Teilt einen langen Beschreibungstext in die erste Zeile (bleibt sichtbar) und den Rest (kommt in den Tooltip).
 * Zeilenumbruch gilt zuerst; ohne Umbruch wird ein Text über 120 Zeichen nach dem ersten Satz geteilt.
 */
export function splitDescription(text: string): { first: string; rest: string } {
  const trimmed = text.trim();
  const nl = trimmed.indexOf("\n");
  if (nl >= 0) return { first: trimmed.slice(0, nl).trim(), rest: trimmed.slice(nl + 1).trim() };
  if (trimmed.length > 120) {
    const m = /^(.{10,}?[.!?])\s+(\S[\s\S]*)$/.exec(trimmed);
    if (m?.[1] && m[2]) return { first: m[1], rest: m[2] };
  }
  return { first: trimmed, rest: "" };
}

/**
 * Kleines Info-Symbol (ⓘ) mit Tooltip. Sichtbar bei Hover, Fokus (Tab) und Klick/Tap; Esc, Verlassen und Klick außerhalb schließen.
 * Der Tooltip steht immer im DOM (`hidden` solange geschlossen), damit `aria-describedby` am Feld ihn findet.
 */
export function FieldHelp({ id, children, label }: { id: string; children: React.ReactNode; label?: string }) {
  const t = useT();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [pinned, setPinned] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const open = hover || focus || pinned;

  useEffect(() => {
    if (!pinned) return;
    const onDown = (e: Event) => {
      if (root.current && !root.current.contains(e.target as Node)) setPinned(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [pinned]);

  return (
    <span ref={root} className="relative inline-flex align-middle" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <button
        type="button"
        className="inline-flex h-5 w-5 items-center justify-center rounded-full text-sm leading-none text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={label ?? t("common.help")}
        aria-expanded={open}
        aria-controls={id}
        onFocus={() => setFocus(true)}
        onBlur={() => {
          setFocus(false);
          setPinned(false);
        }}
        onClick={() => setPinned((p) => !p)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) {
            e.stopPropagation();
            setHover(false);
            setFocus(false);
            setPinned(false);
          }
        }}
      >
        <span aria-hidden="true">ⓘ</span>
      </button>
      <span
        id={id}
        role="tooltip"
        hidden={!open}
        className="absolute left-0 top-full z-50 mt-1 w-64 max-w-[80vw] whitespace-normal rounded-md border bg-popover p-2 text-xs font-normal leading-snug text-popover-foreground shadow-md"
      >
        {children}
      </span>
    </span>
  );
}

/** Label mit Info-Symbol nebeneinander. */
export function LabelWithHelp({ children, help }: { children: React.ReactNode; help: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1">
      {children}
      {help}
    </span>
  );
}
