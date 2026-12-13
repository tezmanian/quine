"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { deleteViewAction, renameViewAction, saveViewAction, setDefaultViewAction, type ViewActionState } from "@/app/views-actions";
import { useT } from "@/i18n/provider";
import { MAX_VIEW_NAME, isCurrentView, viewHref, type SavedView, type ViewScope } from "@/lib/saved-views";

type Mode = "idle" | "save" | "rename";

/**
 * Gespeicherte Ansichten (Board oder Archiv): Auswahl als Links, Speichern, Umbenennen, Löschen, Standard setzen und „Link kopieren“.
 * `views` ist `undefined`, wenn es sie nicht gibt (`status` `off`: kein auth-Plugin, `error`: Laden schlug fehl): dann steht ein Hinweis da, „Link kopieren“ geht trotzdem.
 * `current` sind die kanonischen Parameter der gezeigten Seite.
 */
export function SavedViews({ scope, views, status = "ok", current }: { scope: ViewScope; views: SavedView[] | undefined; status?: "ok" | "off" | "error"; current: Record<string, string> }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [mode, setMode] = useState<Mode>("idle");
  const [name, setName] = useState("");
  const [asDefault, setAsDefault] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [copied, setCopied] = useState(false);
  const active = views?.find((v) => isCurrentView(v, current));

  const done = (state: ViewActionState, then?: () => void) => {
    if (!state.ok) {
      setError(state.error);
      return;
    }
    setError(undefined);
    setMode("idle");
    setName("");
    setAsDefault(false);
    then?.();
    router.refresh();
  };
  const run = (job: () => Promise<ViewActionState>, then?: () => void) => start(async () => done(await job(), then));

  const copy = () => {
    void navigator.clipboard?.writeText(window.location.href).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const small = "rounded-md border px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-50";

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="saved-views" role="group" aria-label={t("savedViews.label")}>
      <span className="text-xs font-medium text-muted-foreground">{t("savedViews.label")}</span>
      {views?.map((v) => (
        <Link
          key={v.id}
          href={viewHref(v)}
          aria-current={active?.id === v.id ? "true" : undefined}
          data-testid="saved-view"
          className={`rounded-md border px-2 py-1 text-xs ${active?.id === v.id ? "bg-zinc-900 text-white" : "hover:bg-zinc-100"}`}
        >
          {v.isDefault && <span aria-label={t("savedViews.default")} title={t("savedViews.default")}>★ </span>}
          {v.name}
        </Link>
      ))}
      {views?.length === 0 && (
        <span className="text-xs text-muted-foreground" data-testid="saved-views-none">
          {t("savedViews.none")}
        </span>
      )}
      {status === "off" && (
        <span className="text-xs text-muted-foreground" data-testid="saved-views-off">
          {t("savedViews.off")}
        </span>
      )}
      {status === "error" && (
        <span className="text-xs text-red-700" data-testid="saved-views-error">
          {t("savedViews.loadError")}
        </span>
      )}
      {views && mode === "idle" && (
        <button type="button" className={small} onClick={() => setMode("save")} data-testid="view-save">
          {t("savedViews.save")}
        </button>
      )}
      {views && active && mode === "idle" && (
        <>
          <button type="button" className={small} disabled={pending} onClick={() => run(() => setDefaultViewAction(scope, active.id, !active.isDefault))} data-testid="view-default">
            {active.isDefault ? t("savedViews.unsetDefault") : t("savedViews.setDefault")}
          </button>
          <button
            type="button"
            className={small}
            onClick={() => {
              setName(active.name);
              setMode("rename");
            }}
            data-testid="view-rename"
          >
            {t("savedViews.rename")}
          </button>
          <button type="button" className={small} disabled={pending} onClick={() => run(() => deleteViewAction(scope, active.id), () => router.replace(scope === "board" ? "/board?view=none" : "/tasks?view=none"))} data-testid="view-delete">
            {t("savedViews.delete")}
          </button>
        </>
      )}
      {views && mode !== "idle" && (
        <form
          className="flex flex-wrap items-center gap-2"
          data-testid="view-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (mode === "save") run(() => saveViewAction(scope, name, current, asDefault));
            else if (active) run(() => renameViewAction(scope, active.id, name));
          }}
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={MAX_VIEW_NAME}
            required
            autoFocus
            aria-label={t("savedViews.name")}
            placeholder={t("savedViews.name")}
            className="h-8 w-44 rounded-md border bg-background px-2 text-sm"
            data-testid="view-name"
          />
          {mode === "save" && (
            <label className="flex items-center gap-1 text-xs">
              <input type="checkbox" checked={asDefault} onChange={(e) => setAsDefault(e.target.checked)} data-testid="view-as-default" />
              {t("savedViews.asDefault")}
            </label>
          )}
          <button type="submit" disabled={pending || name.trim() === ""} className={small} data-testid="view-submit">
            {mode === "save" ? t("savedViews.saveSubmit") : t("savedViews.renameSubmit")}
          </button>
          <button type="button" className={small} onClick={() => { setMode("idle"); setError(undefined); }}>
            {t("savedViews.cancel")}
          </button>
        </form>
      )}
      <button type="button" className={small} onClick={copy} data-testid="view-copy">
        {copied ? t("savedViews.copied") : t("savedViews.copy")}
      </button>
      {error && (
        <span role="alert" className="text-xs text-red-700" data-testid="view-error">
          {error}
        </span>
      )}
    </div>
  );
}
