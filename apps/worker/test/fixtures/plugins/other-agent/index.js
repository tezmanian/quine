globalThis.__trapLoaded = [...(globalThis.__trapLoaded ?? []), "other-agent"];
export default function factory() {
  throw new Error("other-agent wurde geladen, obwohl ein anderer Agent gewählt ist");
}
