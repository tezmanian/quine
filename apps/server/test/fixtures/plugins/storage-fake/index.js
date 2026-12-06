// Hält fest, mit welcher Konfiguration der Server das Storage-Plugin geladen hat.
// Über globalThis, damit der Test denselben Zustand sieht, egal wie das Modul geladen wurde.
export default function factory(ctx) {
  const seen = { config: ctx.config, migrated: 0, closed: 0 };
  globalThis.__quineFakeStorage = seen;
  return {
    id: "fake",
    migrate: async () => {
      seen.migrated += 1;
    },
    close: () => {
      seen.closed += 1;
    },
  };
}
