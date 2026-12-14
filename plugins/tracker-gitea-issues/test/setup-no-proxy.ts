import { beforeAll } from "vitest";
import { stripProxyEnv } from "./proxy-env.js";

// msw fängt fetch im Testprozess ab. In der Sandbox sind HTTP(S)_PROXY und NODE_USE_ENV_PROXY=1 gesetzt; dann
// schickt Node die Anfragen über den Env-Proxy-Dispatcher, am msw-Interceptor vorbei. Die Variablen stehen schon
// in vitest.config.ts nicht mehr in der Umgebung der Worker; hier zur Sicherheit noch einmal, bevor msw listen() ruft.
stripProxyEnv();
beforeAll(() => stripProxyEnv());
