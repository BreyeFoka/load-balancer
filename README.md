# Load balancer

A load balancer written in TypeScript on Node.js. It proxies HTTP (layer 7) and raw TCP (layer 4), checks the health of its backends, and changes its configuration while it runs without dropping traffic. You can run it as a server or use it as a library inside your own app.

## What it does

- Two proxies. The HTTP proxy routes by path and header, retries failed requests and can keep a client on the same backend. The TCP proxy forwards raw connections and can send the PROXY protocol header, so the backend still sees the client's address.
- Seven ways to pick a backend: round robin, weighted round robin, random, least connections, power of two choices (`p2c`), peak EWMA (which prefers the fastest backend) and consistent hashing with bounded load (so one busy key can't overload a single node).
- Active health checks over HTTP or TCP, plus outlier detection that takes a backend out of rotation after repeated failures and brings it back later.
- A retry budget, so retries can't pile up and make an outage worse.
- Hot reload. Edit the config file, or send a new one to the control API, and the balancer works out what changed and applies only that. New listeners bind and new backends start taking traffic without a restart.
- A control API and a small web UI to see the pools, drain a backend before maintenance, validate a config and follow events.

## Quick start

Needs Node.js 22.18 or newer and pnpm. Running the tests needs Node.js 24, because they use `await using`.

```bash
pnpm install
pnpm build
node packages/server/dist/main.js examples/lb.config.yaml
```

The admin API and UI run on `http://127.0.0.1:8081`.

Or with Docker:

```bash
docker build -t balancer .
docker run -p 8080:8080 -v $PWD/examples/lb.config.yaml:/app/lb.config.yaml balancer
```

## Configuration

A short example. [`examples/lb.config.yaml`](examples/lb.config.yaml) has a full one with an HTTP API pool, a cache pool and a Postgres pool, and the test suite checks it against the schema.

```yaml
version: 1

pools:
  api:
    algorithm: peak-ewma
    backends:
      - https://api-1.internal:8443
      - https://api-2.internal:8443
    healthCheck:
      type: http
      path: /healthz
      intervalMs: 5000
    retry:
      maxAttempts: 2
      on: [connect-failure, reset]

listeners:
  - name: public-http
    protocol: http
    bind: { address: 0.0.0.0, port: 8080 }
    defaultPool: api
```

The config path comes from `BALANCER_CONFIG`, the first argument, or `lb.config.yaml` in the current folder.

The admin API binds to `127.0.0.1` by default. If you expose it, set `admin.token` (16 characters or more) and send it as a bearer token, because anyone who can reach it can redirect traffic.

## Control API

| Method and path | What it does |
| --- | --- |
| `GET /api/health` | Liveness check |
| `GET /api/config` | The running config |
| `PUT /api/config` | Replace the config and apply the difference |
| `POST /api/config/validate` | Check a config without applying it |
| `GET /api/snapshot` | Pools, backends, health and load right now |
| `GET /api/events` | Recent events: health changes, ejections, reloads |
| `POST` or `DELETE /api/pools/:pool/backends/:id/drain` | Drain a backend, or put it back |

## As a library

```ts
import { createBalancer } from '@balancer/sdk';

const lb = createBalancer({
  pools: {
    api: {
      algorithm: 'peak-ewma',
      backends: ['https://api-1.internal', 'https://api-2.internal'],
      healthCheck: { type: 'http', path: '/healthz' },
    },
  },
});

const res = await lb.pool('api').fetch('/v1/widgets');
```

`pick()` returns a backend without sending anything, and `run()` calls your own function with a backend, records how long it took and retries on failure.

## Layout

| Package | What it holds |
| --- | --- |
| `core` | Config schema, backend pools and the balancing algorithms |
| `config` | Loading, validating and watching the YAML file |
| `runtime` | Health checks, outlier detection, retry budget, config diffing |
| `proxy-http` | The layer 7 proxy |
| `proxy-tcp` | The layer 4 proxy and PROXY protocol |
| `control-api` | Admin API and event log |
| `ui` | The web UI |
| `sdk` | The library API |
| `server` | The runnable server that ties it together |

Dependencies only point one way. `core` knows nothing about sockets, `runtime` adds time and I/O, and the proxies, the admin API and the SDK sit on top. Because `core` does no I/O, both proxies and the SDK make the same decisions, and the algorithms are tested without opening a socket.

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

### Peak EWMA for latency-aware balancing

Least connections can't tell a slow backend from a busy one. Peak EWMA multiplies a decaying latency estimate by projected concurrency, so it sees both. The `+1` counts the request being placed. A backend with no samples yet is treated as fast, so a new backend gets enough traffic to be measured.

### Power of two choices for several processes

When several balancer processes each track only their own in-flight counts, global least connections sends all of them to the same "idle" backend at once. Sampling two backends and taking the better one gets close to least-loaded without that herding.

### Consistent hashing with bounded load

Plain consistent hashing lets one hot key overload one node. Each backend gets 160 virtual nodes on the ring, and once a backend is above `boundedLoadFactor` times the average load (1.25 by default), requests move on to the next node. Most keys still land on the same backend.

### A retry budget, not just a retry count

A per-request `maxAttempts` still multiplies load during an outage. The pool-wide budget caps concurrent retries at a share of concurrent requests (0.2 means at most 20% extra load). Both proxies share it, because an HTTP retry and a TCP reconnect cost the same capacity.

### Active checks and outlier detection are separate

Active probes ask "is it reachable?" on a schedule. Outlier detection reacts to real traffic failing between probes. A backend that passes active checks again is let back in early.

### Reload by diff

A new config becomes a list of add, remove and update operations instead of a rebuild of every pool, so a reload doesn't reset health state or latency history.

## Known limitations

- TLS certificates aren't verified (`rejectUnauthorized: false`), both for HTTP health probes and for TLS connections from the proxies to backends. A probe proves a backend is reachable, not who it is.
- In-flight counts and sessions live in one process. Running several replicas needs `p2c` or `random`, or sticky routing in front.
- Node.js only. `core` does no I/O so that it could be ported to a native engine, but no such port exists.

## Tests

```bash
pnpm test
```

204 tests, using Node's built-in test runner. They cover every algorithm, the config schema, the proxies, and hot reload against real traffic.
