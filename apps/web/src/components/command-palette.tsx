"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/modal";
import { useShortcuts, type PaletteAction } from "@/components/shortcuts-provider";
import { useT } from "@/i18n/provider";
import { actionEntry, buildEntries, searchEntries, type PaletteEntry, type PaletteProject, type PaletteTask } from "@/lib/palette";
import type { NavItem } from "@/lib/nav";
import { statusLabel } from "@/lib/status";

export interface CommandPaletteProps {
  pages: readonly NavItem[];
  projects: readonly PaletteProject[];
  tasks: readonly PaletteTask[];
}

/** Befehlspalette (Strg/Cmd+K): Aufgaben, Projekte, Seiten und Aktionen der geöffneten Seite. Zustand und Tastenkürzel liegen im `ShortcutsProvider`. */
export function CommandPalette(props: CommandPaletteProps) {
  const { dialog, close } = useShortcuts();
  const t = useT();
  if (dialog !== "palette") return null;
  return (
    <Modal label={t("palette.title")} onClose={close}>
      <PaletteBody {...props} />
    </Modal>
  );
}

function PaletteBody({ pages, projects, tasks }: CommandPaletteProps) {
  const t = useT();
  const router = useRouter();
  const { actions, close } = useShortcuts();
  const uid = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [confirming, setConfirming] = useState<PaletteAction | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);

  const entries = useMemo(() => buildEntries({ t, pages, projects, tasks, statusLabel: (s) => statusLabel(s, t) }), [t, pages, projects, tasks]);
  const groups = useMemo(() => searchEntries([...actions.map(actionEntry), ...entries], query), [actions, entries, query]);
  const options = useMemo(() => groups.flatMap((g) => g.entries), [groups]);
  const current = Math.min(active, Math.max(0, options.length - 1));
  const optionId = (i: number) => `${uid}-option-${i}`;

  useEffect(() => {
    input.current?.focus();
  }, []);
  useEffect(() => {
    document.getElementById(optionId(current))?.scrollIntoView?.({ block: "nearest" });
  }, [current]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    if (entry.kind === "action") {
      const action = actions.find((a) => `action:${a.id}` === entry.id);
      if (!action) return;
      if (action.confirm) {
        setConfirming(action);
        return;
      }
      run(action);
      return;
    }
    close();
    if (entry.href) router.push(entry.href);
  };
  // Die Aktion läuft nach dem Schließen, wenn der Fokus wieder auf der Seite liegt.
  const run = (action: PaletteAction) => {
    close();
    setTimeout(action.run, 0);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    const n = options.length;
    if (e.key === "ArrowDown" && n > 0) {
      e.preventDefault();
      setActive((current + 1) % n);
    } else if (e.key === "ArrowUp" && n > 0) {
      e.preventDefault();
      setActive((current - 1 + n) % n);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(options[current]);
    }
  };

  if (confirming) {
    return (
      <div className="space-y-4 p-4" data-testid="palette-confirm">
        <p id={`${uid}-confirm`} className="text-sm font-medium">
          {confirming.confirm}
        </p>
        <div className="flex justify-end gap-2">
          <button type="button" autoFocus className="rounded-md border border-input px-3 py-1.5 text-sm" onClick={() => setConfirming(undefined)}>
            {t("palette.confirm.back")}
          </button>
          <button type="button" className="rounded-md bg-destructive px-3 py-1.5 text-sm text-white" onClick={() => run(confirming)} data-testid="palette-confirm-yes">
            {confirming.label}
          </button>
        </div>
      </div>
    );
  }

  let index = -1;
  return (
    <div>
      <div className="flex items-center gap-2 border-b p-3">
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-label={t("palette.placeholder")}
          aria-expanded={options.length > 0}
          aria-controls={`${uid}-list`}
          aria-autocomplete="list"
          aria-activedescendant={options.length > 0 ? optionId(current) : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={t("palette.placeholder")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          className="h-10 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm"
          data-testid="palette-input"
        />
        <button type="button" className="h-10 rounded-md border border-input px-3 text-sm" onClick={close}>
          {t("palette.close")}
        </button>
      </div>
      <div role="status" aria-live="polite" className="sr-only" data-testid="palette-count">
        {options.length === 0 ? t("palette.none") : t("palette.count", { count: options.length })}
      </div>
      <div id={`${uid}-list`} role="listbox" aria-label={t("palette.results")} className="max-h-[50vh] overflow-y-auto p-2" data-testid="palette-list">
        {options.length === 0 && (
          <p className="px-2 py-3 text-sm text-muted-foreground" data-testid="palette-none">
            {t("palette.none")}
          </p>
        )}
        {groups.map((g) => (
          <div key={g.kind} role="group" aria-labelledby={`${uid}-group-${g.kind}`} className="mb-1">
            <div id={`${uid}-group-${g.kind}`} role="presentation" className="px-2 py-1 text-xs font-semibold uppercase text-muted-foreground">
              {t(`palette.groups.${g.kind}`)}
            </div>
            {g.entries.map((entry) => {
              const i = ++index;
              return (
                <div
                  key={entry.id}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === current}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(entry)}
                  onMouseMove={() => i !== current && setActive(i)}
                  className={`flex cursor-pointer items-baseline justify-between gap-3 rounded-md px-2 py-2 text-sm ${i === current ? "bg-accent text-accent-foreground" : ""}`}
                >
                  <span className="min-w-0 truncate">{entry.label}</span>
                  {entry.hint && <span className="shrink-0 text-xs text-muted-foreground">{entry.hint}</span>}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
