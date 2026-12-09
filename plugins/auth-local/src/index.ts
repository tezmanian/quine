import type { AuthProvider, PluginFactory } from "@quine/plugin-sdk";
import { LocalAuthProvider } from "./provider.js";

export { LocalAuthProvider, PROVIDER_ID, WRONG_CREDENTIALS } from "./provider.js";

/** Plugin-Fabrik. Ohne `ctx.credentials` (kein Storage mit auth, Host ohne Option) gibt es nichts zu prüfen. */
const factory: PluginFactory<AuthProvider> = (ctx) => {
  if (ctx.credentials === undefined) {
    throw new Error(
      "auth-local braucht die Passwort-Prüfung des Servers (ctx.credentials): Das Storage-Plugin muss auth unterstützen und der Server muss sie bereitstellen",
    );
  }
  return new LocalAuthProvider(ctx.credentials);
};

export default factory;
