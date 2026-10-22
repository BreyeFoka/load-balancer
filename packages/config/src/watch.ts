import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

import { ConfigError } from './errors.ts';
import { loadConfigFile, type LoadedConfig } from './load.ts';

export interface WatchHandlers {
  /** Called with each successfully validated document, including on first load. */
  onChange(loaded: LoadedConfig): void | Promise<void>;
  /**
   * Called when the file changes into an invalid state. The previous config
   * stays live — a typo in the editor must never take traffic down.
   */
  onError?(error: ConfigError): void;
}

export interface WatchOptions {
  /**
   * Quiet period after the last filesystem event before reloading. Editors emit
   * several events per save; without this we would parse a truncated file.
   */
  readonly debounceMs?: number;
  /** Load and emit the current file immediately on start. */
  readonly loadImmediately?: boolean;
}

export interface ConfigWatcher {
  readonly path: string;
  close(): void;
  /** Force a reload now, bypassing the debounce. Used by an explicit UI "reload". */
  reload(): Promise<void>;
}

/**
 * Watch a config file for changes and hot reload it.
 *
 * Watches the *directory* rather than the file: editors and our own
 * {@link writeConfigFile} save via write-temp-then-rename, which replaces the
 * inode. A watch on the file itself would follow the old inode and go silent
 * after the very first save — the classic hot reload bug.
 */
export function watchConfigFile(
  path: string,
  handlers: WatchHandlers,
  options: WatchOptions = {},
): ConfigWatcher {
  const absolute = resolve(path);
  const directory = dirname(absolute);
  const filename = basename(absolute);
  const debounceMs = options.debounceMs ?? 100;

  let timer: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;
  let closed = false;
  let lastRaw: string | undefined;
  /** Serialises reloads so a burst of saves cannot interleave two loads. */
  let pending: Promise<void> = Promise.resolve();

  const runReload = async (): Promise<void> => {
    if (closed) return;
    try {
      const loaded = await loadConfigFile(absolute);
      // Editors often rewrite identical content (format-on-save, touch). Applying
      // a no-op config would churn health checkers for nothing.
      if (loaded.raw === lastRaw) return;
      lastRaw = loaded.raw;
      await handlers.onChange(loaded);
    } catch (cause) {
      const error =
        cause instanceof ConfigError
          ? cause
          : new ConfigError(`reload of ${absolute} failed`, [
              { path: '', message: cause instanceof Error ? cause.message : String(cause) },
            ], absolute);
      handlers.onError?.(error);
    }
  };

  const enqueue = (): Promise<void> => {
    pending = pending.then(runReload, runReload);
    return pending;
  };

  const schedule = (): void => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void enqueue();
    }, debounceMs);
    // Don't hold the process open purely to service a pending reload.
    timer.unref?.();
  };

  watcher = watch(directory, (_event, changed) => {
    // `changed` is null on some platforms; be conservative and reload.
    if (changed === null || changed === filename) schedule();
  });

  watcher.on('error', (cause) => {
    handlers.onError?.(
      new ConfigError(`watch of ${directory} failed`, [{ path: '', message: String(cause) }], absolute),
    );
  });

  if (options.loadImmediately !== false) void enqueue();

  return {
    path: absolute,
    close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      watcher?.close();
      watcher = undefined;
    },
    reload() {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      // Clear the dedupe guard so an explicit reload always re-applies.
      lastRaw = undefined;
      return enqueue();
    },
  };
}
