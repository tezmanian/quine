import type { Notifier, PluginFactory } from "@factory/plugin-sdk";

const factory: PluginFactory<Notifier> = () => {
  throw new Error("Absicht: Start fehlgeschlagen");
};

export default factory;
