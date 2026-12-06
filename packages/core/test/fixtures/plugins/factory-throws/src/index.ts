import type { Notifier, PluginFactory } from "@quine/plugin-sdk";

const factory: PluginFactory<Notifier> = () => {
  throw new Error("Absicht: Start fehlgeschlagen");
};

export default factory;
