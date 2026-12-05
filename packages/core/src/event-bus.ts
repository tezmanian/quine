import type { EventBus, FactoryEvent } from "@factory/plugin-sdk";

export type FactoryEventType = FactoryEvent["type"];
export type FactoryEventOf<K extends FactoryEventType> = Extract<FactoryEvent, { type: K }>;
export type Unsubscribe = () => void;

export interface TypedEventBusOptions {
  /**
   * Wird für jeden Fehler eines Abonnenten aufgerufen. Ohne Angabe laufen
   * erst alle Abonnenten, danach wirft `emit` die gesammelten Fehler
   * (einzeln oder als `AggregateError`).
   */
  onError?: (error: unknown, event: FactoryEvent) => void;
}

type AnyHandler = (event: FactoryEvent) => void;

/**
 * Synchroner, über `FactoryEvent` typisierter Event-Bus.
 * `emit` ruft alle passenden Abonnenten der Reihe nach auf, bevor es zurückkehrt.
 */
export class TypedEventBus implements EventBus {
  private readonly byType = new Map<FactoryEventType, Set<AnyHandler>>();
  private readonly any = new Set<AnyHandler>();
  private readonly onError: ((error: unknown, event: FactoryEvent) => void) | undefined;

  constructor(options: TypedEventBusOptions = {}) {
    this.onError = options.onError;
  }

  /** Abonniert einen Ereignistyp. Gibt eine Funktion zum Abbestellen zurück. */
  on<K extends FactoryEventType>(type: K, handler: (event: FactoryEventOf<K>) => void): Unsubscribe {
    let set = this.byType.get(type);
    if (!set) {
      set = new Set();
      this.byType.set(type, set);
    }
    // Sicher: emit ruft Handler nur mit Ereignissen dieses Typs auf.
    const h = handler as AnyHandler;
    set.add(h);
    return () => {
      set.delete(h);
    };
  }

  /** Wie `on`, aber nur für das nächste Ereignis dieses Typs. */
  once<K extends FactoryEventType>(type: K, handler: (event: FactoryEventOf<K>) => void): Unsubscribe {
    const off = this.on(type, (event) => {
      off();
      handler(event);
    });
    return off;
  }

  /** Abonniert alle Ereignisse. */
  onAny(handler: (event: FactoryEvent) => void): Unsubscribe {
    this.any.add(handler);
    return () => {
      this.any.delete(handler);
    };
  }

  emit(event: FactoryEvent): void {
    // Kopie, damit An- und Abmelden während der Zustellung sicher ist.
    const handlers = [...(this.byType.get(event.type) ?? []), ...this.any];
    const errors: unknown[] = [];
    for (const handler of handlers) {
      try {
        handler(event);
      } catch (error) {
        if (this.onError) this.onError(error, event);
        else errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} Abonnenten von ${event.type} sind fehlgeschlagen`);
  }

  /** Anzahl der Abonnenten (für Tests und Diagnose). */
  listenerCount(type?: FactoryEventType): number {
    if (type === undefined) {
      let n = this.any.size;
      for (const set of this.byType.values()) n += set.size;
      return n;
    }
    return (this.byType.get(type)?.size ?? 0) + this.any.size;
  }
}
