# Aufgabenpause: Ereignis für die Live-Aktualisierung

Beim Pausieren/Fortsetzen einer Aufgabe sendet der Server kein Ereignis; andere offene Browserfenster ziehen erst beim nächsten Neuladen nach. Die Seite, die die Aktion auslöst, wird per `revalidatePath` aktualisiert.

**Warum kein vorhandenes Ereignis:** `FactoryEvent` (`packages/plugin-sdk/src/index.ts`) hat kein passendes Ereignis. `task.status` mit unverändertem Status würde zwar die Web-UI neu laden lassen (`live-refresh.tsx`, `sidebar-refresh.tsx`), aber `Intake` (`bus.on("task.status")`) und Plugins lesen es als echten Statuswechsel, und `via` verlangt ein `WorkflowEvent`, das es für die Pause nicht gibt. Das wäre eine Zweckentfremdung.

**Vorschlag (SDK):** `FactoryEvent` um `{ type: "task.paused"; taskId: Id; paused: boolean; by?: string; at: IsoDate }` erweitern. Danach: `TaskService.pauseTask/resumeTask` senden es genau einmal bei einer echten Änderung (nicht bei idempotenter Wiederholung); `live-refresh.tsx` und `sidebar-refresh.tsx` laden bei dem Typ neu.
