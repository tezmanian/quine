import { Alert } from "@/components/ui/alert";
import { Dismissable } from "@/components/dismissable";
import type { Format } from "@/i18n/format";
import type { TFunction } from "@/i18n/translate";
import type { VersionInfo } from "@/lib/types";

const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : "?");
type Kind = VersionInfo["update"]["notes"][number]["kind"];
const KINDS: readonly Kind[] = ["env", "restart-worker", "migration", "other"];

/**
 * Hinweis auf neue Version für Admins (Server-Komponente; nur das Schließen läuft im Browser). Zeigt:
 * - „N Änderungen seit dem Deploy“ mit den gemergten PRs, den Hinweisen aus deren Text und den Befehlen,
 * - „Stand unbekannt“, wenn der Server seinen Build-Commit nicht kennt (statt eines falschen Vergleichs),
 * - Worker, die einen anderen Stand als der Server melden (unbekannter Stand zählt nicht als abweichend).
 * Alle Texte aus dem PR sind reiner Text (React maskiert sie); Links nur auf die https-Adresse des PR. Nichts, wenn das Quine-Repo
 * nicht konfiguriert ist und alle Stände übereinstimmen. Es gibt hier kein Update, nur die Befehle für den Betreiber.
 */
export function UpdateBanner({ info, t, format }: { info: VersionInfo | undefined; t: TFunction; format: Format }) {
  if (!info) return null;
  const { update } = info;
  const mismatched = info.workers.filter((w) => w.matchesServer === false);
  const behind = update.state === "behind" || update.state === "diverged";
  const unknownSha = update.state === "unknown" && update.reason === "no-build-sha";
  const unsupported = update.state === "unknown" && update.reason === "unsupported";
  const failed = update.state === "unknown" && update.reason === "error";
  if (!behind && !unknownSha && !unsupported && !failed && mismatched.length === 0) return null;

  // Schließen gilt je Stand von main und je Befund; ein neuer Merge bringt den Hinweis zurück.
  const key = `quine-update-dismissed:${update.mainSha ?? "-"}:${update.state}:${update.reason ?? ""}:${mismatched.map((w) => w.workerId).join(",")}`;
  return (
    <Dismissable storageKey={key} label={t("system.update.close")}>
      <div className="space-y-2" data-testid="update-banner">
        {behind && (
          <Alert variant="warning" data-testid="update-behind">
            <p className="font-medium">{update.state === "diverged" ? t("system.update.titleDiverged") : t("system.update.title", { count: update.behind })}</p>
            <p className="mt-1">{update.state === "diverged" ? t("system.update.divergedHint", { sha: short(update.deployedSha) }) : t("system.update.intro")}</p>
            <p className="mt-1 text-xs">
              {t("system.update.deployed", { sha: short(update.deployedSha) })} · {t("system.update.main", { sha: short(update.mainSha) })}
              {update.checkedAt ? ` · ${t("system.update.checkedAt", { at: format.dateTime(update.checkedAt) })}` : ""}
            </p>
            {update.changes.length > 0 && (
              <div className="mt-2">
                <p className="font-medium">{t("system.update.changes")}</p>
                <ul className="list-disc pl-5" data-testid="update-changes">
                  {update.changes.map((c) => (
                    <li key={c.number}>
                      {c.url ? (
                        <a className="underline" href={c.url} target="_blank" rel="noopener noreferrer">
                          #{c.number} {c.title}
                        </a>
                      ) : (
                        <span>
                          #{c.number} {c.title}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {update.notes.length > 0 && (
              <div className="mt-2">
                <p className="font-medium">{t("system.update.notes")}</p>
                <ul className="list-disc pl-5" data-testid="update-notes">
                  {[...update.notes]
                    .sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind))
                    .map((n, i) => (
                      <li key={`${n.number}-${i}`} data-kind={n.kind}>
                        <strong>{t(`system.update.kind.${n.kind}`)}:</strong> {n.text} <span className="text-xs">({t("system.update.noteFrom", { number: n.number })})</span>
                      </li>
                    ))}
                </ul>
              </div>
            )}
            {update.state === "behind" && update.commands.length > 0 && (
              <div className="mt-2">
                <p className="font-medium">{t("system.update.commands")}</p>
                <pre className="mt-1 overflow-x-auto rounded bg-white/60 p-2 text-xs" data-testid="update-commands">
                  <code>{update.commands.join("\n")}</code>
                </pre>
              </div>
            )}
            {update.error && <p className="mt-2 text-xs">{t("system.update.errorStale", { message: update.error })}</p>}
          </Alert>
        )}
        {unknownSha && (
          <Alert variant="default" data-testid="update-unknown">
            <p className="font-medium">{t("system.update.unknown")}</p>
            <p className="mt-1">{t("system.update.unknownHint")}</p>
          </Alert>
        )}
        {unsupported && (
          <Alert variant="default" data-testid="update-unsupported">
            {t("system.update.unsupported")}
          </Alert>
        )}
        {failed && (
          <Alert variant="destructive" data-testid="update-error">
            {t("system.update.error", { message: update.error ?? "" })}
          </Alert>
        )}
        {mismatched.length > 0 && (
          <Alert variant="warning" data-testid="update-workers">
            <p className="font-medium">{t("system.workers.title")}</p>
            <ul className="list-disc pl-5">
              {mismatched.map((w) => (
                <li key={w.workerId}>{t("system.workers.row", { id: w.workerId, sha: short(w.sha), server: short(info.server.sha) })}</li>
              ))}
            </ul>
            <p className="mt-1">{t("system.workers.hint")}</p>
          </Alert>
        )}
      </div>
    </Dismissable>
  );
}
