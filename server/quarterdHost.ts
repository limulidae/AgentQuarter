/**
 * Main's quarterd manager lives in server/quarterdManager.ts: it
 * spawns/supervises the quarterd background daemon (or attaches to a
 * standalone one), routes every local subscription-CLI task and probe
 * through it over local IPC, and forwards its audit lines. This file
 * re-exports it under the original name.
 */
export {
  localQuarterd,
  QuarterdHost,
  writeQuarterdToConfigFile,
  type LocalTaskRequest,
  type QuarterdAudit,
  type QuarterdStatus,
} from './quarterdManager.js';
export { registrationFromStored } from '../quarterd/deployment.js';
