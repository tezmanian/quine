import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workspace-Pakete (@quine/core) direkt aus der Quelle laden, ohne Build.
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    // Die Suite läuft in der Sandbox des Workers (Prüfung vor dem Push) mit vielen Dateien parallel und deutlich langsamer als in der
    // CI (~335 s). Der jeweils erste Test einer Datei trägt dann den Aufbau (Plugins laden, Datenbank) und riss das Standardlimit von
    // 5 s, obwohl er allein in Millisekunden läuft. 20 s lassen Luft; hängende Tests fallen weiterhin auf.
    // Kein einzelner Test soll allein länger als 5 s brauchen (gemessen ohne Last). Tests, die länger laufen, stehen im Log
    // (`slowTestThreshold`). Zeitabhängige Tests brauchen keine echte Wartezeit: injizierte Uhr (`createMcpApp(quine, now)`,
    // `setup({ now })`) oder `vi.useFakeTimers({ toFake: ["Date"] })`, damit sie nicht von der Geschwindigkeit des Runners abhängen.
    slowTestThreshold: 5_000,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
