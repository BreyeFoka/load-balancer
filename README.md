# balancer

A load balancer written in TypeScript on Node.js. It proxies HTTP (L7) and raw TCP (L4), checks backend health, reloads its config without dropping traffic, and ships the same balancing logic as a library you can use inside your own app.

No runtime dependencies beyond `yaml` and `zod`. 204 tests run with `node --test`. Uses pnpm workspaces.

## What it does

- **Seven balancing algorithms:** round robin, weighted round robin, least connections, weighted random, power of two choices, peak EWMA, and consistent hashing with bounded load.
- **Two data planes:** an HTTP proxy with path routing, retries and session affinity, and a TCP proxy with PROXY protocol support.
- **Health:** active HTTP or TCP probes on a fixed interval, plus passive outlier detection that ejects a backend after repeated failures.
- **Retry budget:** retries can only add a set fraction of extra load, so a struggling backend is not buried by its own retries.
- **Hot reload:** edit the config file or `PUT /api/config`, and the running balancer applies only the difference. Backends that stay keep their connection counts and latency history.
- **Admin API and dashboard:** live snapshot of pools and backends, an event stream, and draining a backend by hand.
- **SDK:** `createBalancer()` gives an app the same pools in-process, with no proxy hop.

## Quick start

Requires Node.js 22.18 or later and pnpm.

```bash
pnpm install
pnpm test                     # type-check and run all 204 tests
pnpm build
node packages/server/dist/main.js examples/lb.config.yaml
```

The config path can also come from `BALANCER_CONFIG`. With the example config, the HTTP listener is on `:8080`, the TCP listener on `:5432`, and the admin dashboard on `http://127.0.0.1:8081`.

With Docker:

```bash
docker build -t balancer .
docker run -p 8080:8080 -p 8081:8081 balancer
```

## Configuration

One YAML or JSON file describes pools, listeners and the admin API. [`examples/lb.config.yaml`](examples/lb.config.yaml) covers every feature, and a test fails if it stops matching the schema.

```yaml
version: 1
pools:
  api:
    algorithm: peak-ewma
    backends:
      - https://api-1.internal:8443
      - host: api-3.internal
        port: 8443
        tls: true
        weight: 2
    healthCheck: { type: http, path: /healthz, intervalMs: 5000 }
    retry: { maxAttempts: 2, on: [connect-failure, reset] }
listeners:
  - name: public-http
    protocol: http
    bind: { address: 0.0.0.0, port: 8080 }
    defaultPool: api
```

Invalid config is rejected with the path of the bad field, and the balancer keeps running on the previous one.

## Architecture

```
packages/
  core/         Pools, backend state, config schema and the algorithms. No I/O.
  config/       Load YAML or JSON, validate it, watch the file for changes.
  runtime/      Health checks, retry budget, session store, config diffing.
  proxy-http/   L7 data plane: routing, forwarding, retries, affinity.
  proxy-tcp/    L4 data plane: TCP forwarding, PROXY protocol.
  control-api/  Admin HTTP API and static dashboard hosting.
  ui/           The dashboard (plain HTML, CSS and JS).
  sdk/          In-process balancing for applications.
  server/       Wires it all into one process with graceful shutdown.
```

The dependency direction is one way: `core` knows nothing about sockets, `runtime` adds time and I/O, and the proxies, admin API and SDK sit on top. Because `core` has no I/O, both proxies and the SDK make exactly the same decisions, and the algorithms are tested without opening a socket.

## How the algorithms choose

| Algorithm | Picks | Good for |
| --- | --- | --- |
| `round-robin` | the next backend in turn | identical backends, even requests |
| `weighted-round-robin` | in turn, in proportion to weight | mixed hardware |
| `least-connections` | fewest requests in flight | requests of very different lengths |
| `random` | at random, weighted | many balancer replicas with no shared state |
| `p2c` | the cheaper of two random backends | several balancer processes, each with only a local view |
| `peak-ewma` | lowest `latency × (inFlight + 1) / weight` | backends that differ in speed |
| `consistent-hash` | a backend by key on a hash ring | cache affinity per user or tenant |

## Design decisions

**Peak EWMA as the latency-aware default.** Least connections cannot tell a slow backend from a busy one. Peak EWMA multiplies a decaying latency estimate by projected concurrency, so it captures both. The `+1` counts the request being placed. A backend with no samples is treated as fast, so new backends receive the traffic needed to measure them.

**Power of two choices for multiple processes.** When several balancer processes each track only their own in-flight counts, global least connections makes them all rush the same "idle" backend. Sampling two backends and taking the better one comes close to least-loaded without that herding.

**Bounded-load consistent hashing.** Plain consistent hashing lets one hot key overload one node. Each backend gets 160 virtual nodes on the ring, and once a backend is above `boundedLoadFactor × average load` (1.25 by default), requests move to the next node on the ring. Most keys still land on the same backend.

**Retry budget, not just a retry count.** A per-request `maxAttempts` still multiplies load during an outage. The pool-wide budget caps concurrent retries at a ratio of concurrent requests (for example 0.2 = at most 20% extra load). Both proxies share it, because an L7 retry and an L4 connect retry cost the same capacity.

**Active checks and outlier detection are separate.** Active probes ask "is it reachable?" on a schedule. Outlier detection reacts to real traffic failing between probes. A backend that passes active checks again is let back in early.

**Reload by diff.** A new config is turned into add, remove and update operations instead of rebuilding every pool, so a reload does not reset health state or latency history.

## Known limitations

- HTTP health probes do not verify TLS certificates (`rejectUnauthorized: false`), so a probe proves reachability, not identity.
- In-flight counts and sessions live in one process. Running several replicas needs `p2c` or `random`, or sticky routing in front.
- Node.js only. `core` has no I/O so that it could be ported to a native engine, but no such port exists.

## Testing

```bash
pnpm test
```

Tests use the Node.js built-in test runner against real sockets on random ports: retries, hot reload of a running listener, draining, TCP proxying and PROXY protocol headers are all exercised end to end.
