/** @quine/cli: `pnpm quine` (Start), `pnpm quine doctor`, Abnahme von Phase 1. */
export { loadContext, repoRoot, isSet, type Context } from "./context.js";
export { Supervisor, type ServiceSpec, type SupervisorOptions } from "./supervisor.js";
export { LinePrefixer, paint, useColor, COLORS } from "./output.js";
export { StartError, buildServices, preflight, startAll, waitForHealth, webAccessProblem } from "./start.js";
export {
  buildUnits,
  checkBuilds,
  checkDataDir,
  checkDocker,
  checkGit,
  checkGithubAccess,
  checkCodex,
  checkImage,
  checkNode,
  checkPnpm,
  checkPorts,
  checkSecrets,
  compareVersions,
  fixWorkerToken,
  formatResults,
  githubRepoOf,
  newestMtime,
  parseVersion,
  runDoctor,
  type CheckResult,
  type DoctorDeps,
  type Level,
} from "./doctor.js";
export { checkPrFiles, taskFor, uniqueFunctionName, formatReport, runAcceptance, type AcceptanceOptions, type AcceptanceReport, type PrFile, type PrVerdict } from "./acceptance.js";
export { exitWhenIdle } from "./exit.js";
