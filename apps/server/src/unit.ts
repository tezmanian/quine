import type { EventBus, StorageProvider } from "@quine/plugin-sdk";
import type { EventQueue } from "./workflow.js";

/**
 * Eine Transaktion plus die Ereignisse, die erst nach dem Commit verschickt
 * werden: Wer ein Ereignis sieht, kann sicher sein, dass der Stand gespeichert
 * ist. Schlägt die Transaktion fehl, geht kein Ereignis raus.
 */
export class UnitOfWork {
  constructor(
    private readonly storage: StorageProvider,
    private readonly bus: EventBus,
  ) {}

  async run<R>(fn: (tx: StorageProvider, out: EventQueue) => Promise<R>): Promise<R> {
    const out: EventQueue = [];
    const result = await this.storage.transaction((tx) => fn(tx, out));
    for (const event of out) this.bus.emit(event);
    return result;
  }

  /** Lesen ohne Transaktion (wartet, wenn gerade eine offen ist). */
  get read(): StorageProvider {
    return this.storage;
  }
}
