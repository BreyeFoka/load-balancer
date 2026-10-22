/**
 * @balancer/control-api — the HTTP surface behind the admin UI.
 *
 * Reads/validates/writes the config file, applies changes to the running
 * `Balancer`, serves a live snapshot, and (optionally) the built UI assets —
 * all on the `admin` listener from the config.
 */

export { ControlApi, type ControlApiOptions } from './server.ts';
export { EventLog, type LoggedEvent } from './event-log.ts';
export { serveStatic } from './static.ts';
