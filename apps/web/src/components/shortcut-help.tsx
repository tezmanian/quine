"use client";

import { Modal } from "@/components/modal";
import { useShortcuts } from "@/components/shortcuts-provider";
import { useT } from "@/i18n/provider";
import { SHORTCUTS } from "@/lib/palette";

/** Übersicht aller Kürzel (mit `?` geöffnet), gespeist aus derselben Tabelle wie der Handler. */
export function ShortcutHelp() {
  const { dialog, close } = useShortcuts();
  const t = useT();
  if (dialog !== "help") return null;
  const scopes = ["global", "task"] as const;
  return (
    <Modal label={t("palette.help.title")} onClose={close}>
      <div className="space-y-4 p-4">
        <h2 className="text-lg font-semibold">{t("palette.help.title")}</h2>
        <p className="text-sm text-muted-foreground">{t("palette.help.note")}</p>
        {scopes.map((scope) => (
          <section key={scope} aria-label={t(`palette.help.${scope}`)}>
            <h3 className="mb-1 text-sm font-semibold">{t(`palette.help.${scope}`)}</h3>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              {scope === "global" && (
                <>
                  <dt>
                    <kbd className="rounded border px-1.5 py-0.5 font-mono text-xs">{t("palette.paletteKey")}</kbd>
                  </dt>
                  <dd>{t("palette.shortcuts.palette")}</dd>
                </>
              )}
              {SHORTCUTS.filter((s) => s.scope === scope).map((s) => (
                <div key={s.id} className="contents">
                  <dt className="flex gap-1">
                    {s.keys.map((k, i) => (
                      <kbd key={i} className="rounded border px-1.5 py-0.5 font-mono text-xs">
                        {k}
                      </kbd>
                    ))}
                  </dt>
                  <dd>{t(s.labelKey)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
        <div className="flex justify-end">
          <button type="button" className="rounded-md border border-input px-3 py-1.5 text-sm" onClick={close}>
            {t("palette.close")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
