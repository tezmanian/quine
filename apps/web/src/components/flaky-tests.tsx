import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getT } from "@/i18n/server";
import type { FlakyTestEntry } from "@/lib/types";

/**
 * „Bekannte Wackler“ auf der Projektseite: rote CI-Läufe, die Quine als fremd erkannt oder nach einem Neustart grün gesehen hat.
 * Gedacht, damit daraus Tickets werden. `entries` = `undefined`: Der Server war nicht erreichbar.
 */
export async function FlakyTestsCard({ entries }: { entries: FlakyTestEntry[] | undefined }) {
  const { t, format } = await getT();
  return (
    <Card id="wackler" data-testid="flaky-tests">
      <CardHeader>
        <CardTitle>{t("flaky.title")}</CardTitle>
        <CardDescription>{t("flaky.description")}</CardDescription>
      </CardHeader>
      <CardContent>
        {entries === undefined ? (
          <p role="alert" className="text-sm text-red-700" data-testid="flaky-error">
            {t("flaky.loadError")}
          </p>
        ) : entries.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="flaky-empty">
            {t("flaky.none")}
          </p>
        ) : (
          <table className="w-full text-sm" data-testid="flaky-table">
            <thead>
              <tr className="border-b text-left text-muted-foreground">
                <th className="py-1 pr-3 font-medium">{t("flaky.name")}</th>
                <th className="py-1 pr-3 font-medium">{t("flaky.firstSeen")}</th>
                <th className="py-1 pr-3 font-medium">{t("flaky.lastSeen")}</th>
                <th className="py-1 text-right font-medium">{t("flaky.count")}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.name} className="border-b last:border-0" data-testid="flaky-row">
                  <td className="py-1 pr-3 font-mono">{e.name}</td>
                  <td className="py-1 pr-3">{format.dateTime(e.firstSeen)}</td>
                  <td className="py-1 pr-3">{format.dateTime(e.lastSeen)}</td>
                  <td className="py-1 text-right tabular-nums">{e.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  );
}
