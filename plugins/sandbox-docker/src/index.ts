import type { PluginFactory, SandboxProvider } from "@quine/plugin-sdk";
import { DockerSandboxProvider, resolveConfig } from "./provider.js";

export {
  DEFAULT_CONFIG,
  DEFAULT_IMAGE,
  DockerSandboxProvider,
  IMAGE_DIR,
  IMAGE_REVISION,
  IMAGE_REVISION_LABEL,
  resolveConfig,
  validateEnv,
  type DockerSandboxConfig,
  type DockerSandboxDeps,
  type DiskUsageEntry,
} from "./provider.js";
export { SandboxError, redact, type SandboxErrorCode } from "./errors.js";
export { spawnRunner, type CommandRunner, type RunOptions, type RunResult } from "./runner.js";
export { nodeStreamRunner, type ChildLike, type StreamRunner } from "./process.js";
export { validateRepoUrl, stripCredentials } from "./git.js";
export { normalizeAllowList, validateMounts, WORKSPACE_PATH, type MountInput } from "./validate.js";

/**
 * Plugin-Fabrik. Öffnet keine Verbindung zu Docker: Ob der Dienst läuft, zeigt sich erst bei `create`
 * (`ping()` prüft es vorab).
 */
const factory: PluginFactory<SandboxProvider> = (ctx) => {
  const config = resolveConfig(ctx.config);
  ctx.log.info("Docker-Sandbox bereit", { image: config.image, workDir: config.workDir });
  return new DockerSandboxProvider(config, { log: ctx.log });
};

export default factory;
