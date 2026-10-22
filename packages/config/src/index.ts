/**
 * @balancer/config — the file side of the file-first configuration model.
 *
 * The config file is the source of truth. The control API and UI read through
 * {@link loadConfigFile} and write through {@link writeConfigFile}; the running
 * balancer picks changes up via {@link watchConfigFile}, no matter who made them.
 */

export { ConfigError, type ConfigIssue } from './errors.ts';
export {
  formatFromPath,
  parseConfigText,
  serializeConfig,
  type ConfigFormat,
} from './format.ts';
export { loadConfigFile, writeConfigFile, type LoadedConfig } from './load.ts';
export {
  watchConfigFile,
  type ConfigWatcher,
  type WatchHandlers,
  type WatchOptions,
} from './watch.ts';
