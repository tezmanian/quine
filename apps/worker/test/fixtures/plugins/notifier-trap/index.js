globalThis.__trapLoaded = [...(globalThis.__trapLoaded ?? []), "notifier-trap"];
export default function factory() {
  throw new Error("notifier-trap wurde geladen");
}
