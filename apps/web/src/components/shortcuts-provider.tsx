"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { createSequencer, ignoreShortcut, isPaletteKey, type ShortcutId } from "@/lib/palette";

/** Aktion, die eine Seite in der Palette anbietet (z. B. „Plan freigeben“). Mit `confirm` fragt die Palette vorher nach. */
export interface PaletteAction {
  id: string;
  label: string;
  run: () => void;
  /** Rückfrage (destruktive Aktionen) */
  confirm?: string;
}

type Dialog = "palette" | "help" | null;

interface ShortcutsValue {
  dialog: Dialog;
  openPalette: () => void;
  openHelp: () => void;
  close: () => void;
  actions: readonly PaletteAction[];
  registerShortcut: (id: ShortcutId, handler: () => void) => () => void;
  registerAction: (action: PaletteAction) => () => void;
  announce: (message: string) => void;
}

const noop = () => undefined;
const Context = createContext<ShortcutsValue>({ dialog: null, openPalette: noop, openHelp: noop, close: noop, actions: [], registerShortcut: () => noop, registerAction: () => noop, announce: noop });

export const useShortcuts = (): ShortcutsValue => useContext(Context);

/** Ein anderer modaler Dialog der Seite (nicht unserer) ist offen: dann gelten keine Kürzel. */
const foreignDialogOpen = (): boolean => document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]') !== null;

/**
 * Globale Tastenkürzel und Zustand der Dialoge (Palette, Hilfe); es ist immer höchstens einer offen. Eingebaut: `g b`, `g a`, `/`, `?`, Strg/Cmd+K.
 * Seitenabhängige Kürzel (`l`, `[`, `]`) melden Komponenten mit `useRegisterShortcut` an, Aktionen der Palette mit `useRegisterPaletteAction`.
 */
export function ShortcutsProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [actions, setActions] = useState<readonly PaletteAction[]>([]);
  const [message, setMessage] = useState("");
  const handlers = useRef(new Map<ShortcutId, () => void>());
  const dialogRef = useRef<Dialog>(null);
  dialogRef.current = dialog;
  const sequencer = useRef(createSequencer());

  const openPalette = useCallback(() => setDialog("palette"), []);
  const openHelp = useCallback(() => setDialog("help"), []);
  const close = useCallback(() => setDialog(null), []);
  const announce = useCallback((text: string) => setMessage((old) => (old === text ? `${text} ` : text)), []);
  const registerShortcut = useCallback((id: ShortcutId, handler: () => void) => {
    handlers.current.set(id, handler);
    return () => {
      if (handlers.current.get(id) === handler) handlers.current.delete(id);
    };
  }, []);
  const registerAction = useCallback((action: PaletteAction) => {
    setActions((list) => [...list.filter((a) => a.id !== action.id), action]);
    return () => setActions((list) => list.filter((a) => a !== action));
  }, []);

  useEffect(() => {
    const run = (id: ShortcutId): boolean => {
      switch (id) {
        case "go-board":
          router.push("/board");
          return true;
        case "go-archive":
          router.push("/tasks");
          return true;
        case "help":
          setDialog("help");
          return true;
        case "search": {
          const field = document.querySelector<HTMLElement>("[data-palette-search]");
          if (field) field.focus();
          else setDialog("palette");
          return true;
        }
        default: {
          const handler = handlers.current.get(id);
          if (!handler) return false;
          handler();
          return true;
        }
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (isPaletteKey(e)) {
        if (e.isComposing) return;
        e.preventDefault(); // Firefox: Strg+K ist sonst die Suchleiste des Browsers
        if (dialogRef.current === "palette") setDialog(null);
        else if (dialogRef.current === null && !foreignDialogOpen()) setDialog("palette");
        return;
      }
      if (ignoreShortcut(e, dialogRef.current !== null || foreignDialogOpen())) {
        sequencer.current.reset();
        return;
      }
      const result = sequencer.current.feed(e.key, Date.now());
      if (result.type === "match" && run(result.id)) e.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router]);

  const value = useMemo(() => ({ dialog, openPalette, openHelp, close, actions, registerShortcut, registerAction, announce }), [dialog, openPalette, openHelp, close, actions, registerShortcut, registerAction, announce]);
  return (
    <Context.Provider value={value}>
      {children}
      <div role="status" aria-live="polite" className="sr-only" data-testid="shortcut-announce">
        {message}
      </div>
    </Context.Provider>
  );
}

/** Meldet ein seitenabhängiges Kürzel an, solange die Komponente eingehängt ist; `handler` darf sich bei jedem Rendern ändern. */
export function useRegisterShortcut(id: ShortcutId, handler: () => void): void {
  const { registerShortcut } = useShortcuts();
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => registerShortcut(id, () => latest.current()), [id, registerShortcut]);
}

/** Bietet eine Aktion in der Palette an, solange `enabled` gilt und die Komponente eingehängt ist. */
export function useRegisterPaletteAction(action: PaletteAction, enabled = true): void {
  const { registerAction } = useShortcuts();
  const latest = useRef(action.run);
  latest.current = action.run;
  const { id, label, confirm } = action;
  useEffect(() => {
    if (!enabled) return undefined;
    return registerAction({ id, label, ...(confirm === undefined ? {} : { confirm }), run: () => latest.current() });
  }, [enabled, id, label, confirm, registerAction]);
}
