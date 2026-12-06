// Der Worker darf nur Agent- und Sandbox-Plugins laden und hat keinen Datenbankzugang: Wird dies geladen, ist etwas falsch.
globalThis.__trapLoaded = [...(globalThis.__trapLoaded ?? []), "storage-trap"];
export default function factory() {
  throw new Error("storage-trap wurde geladen");
}
