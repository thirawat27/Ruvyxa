# Architecture

> **Tutorial goal:** trace one request and one build so you can reason about framework boundaries.
> **Start from:** the application workflow in [CLI](10-cli.md). **Checkpoint:** explain which layer
> discovers routes, builds modules, and renders a response.

## Boundary map

```mermaid
flowchart TB
  CLI[ruvyxa_cli] --> GRAPH[ruvyxa_graph]
  CLI --> BUNDLER[ruvyxa_bundler]
  CLI --> SERVER[ruvyxa_dev_server]
  SERVER --> MW[ruvyxa_middleware]
  CLI --> DIAG[ruvyxa_diagnostics]
  CLI --> TUI[ruvyxa_tui]
  SERVER --> TUI
  BUNDLER --> RT[packages/ruvyxa runtime]
  APP[Application + config] --> CLI
  APP --> REACT[@ruvyxa/react]
  APP --> CORE[@ruvyxa/core]
```

`ruvyxa_cli` owns commands, config loading, build output, prerendering, artifact caching, adapter
selection, and package-facing execution. `ruvyxa_graph` discovers and validates file-system routes
and rendering intent. `ruvyxa_bundler` compiles TypeScript/JSX, resolves/links modules, splits
chunks, minifies, writes source maps, handles styles, caches incrementally, and checks server/client
boundaries. `ruvyxa_image` decodes, resizes, and encodes images for the build, the dev server, and,
as WebAssembly, the deployed one. `ruvyxa_dev_server` serves `ruvyxa dev`: it supplies Axum serving,
routing, HMR, worker pools, render cache/pipeline, static assets, i18n, image handling, and the
bridge to the project worker.

`ruvyxa_middleware` owns built-in middleware configuration/stack, the shared route-rule evaluator,
and the project worker host. `ruvyxa_diagnostics` holds shared diagnostic reporting. `ruvyxa_tui`
owns shared terminal layout, progress, mascot, and theme primitives used by both the CLI and
server-facing command output. JavaScript runtime files in `packages/ruvyxa/runtime/` execute
rendering/compiler/worker/adapters at the boundary where Rust invokes TypeScript/React work.

## Request lifecycle

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Dev/prod server
  participant M as Middleware/route rules
  participant R as Router/render pipeline
  participant W as Worker pool
  C->>S: Request
  S->>M: request hooks / built-ins
  M->>R: route or Response
  R->>W: API or React render work
  W-->>R: Response/HTML
  R->>M: response hooks
  M-->>C: Response
```

`headers()`, `redirects()`, `rewrites()`, and `proxy.handler` from the config run in a fixed order
ahead of routing; a `proxy.handler` answer or forward crosses one process boundary on the native
host and none in a deployed build. Worker settings are process controls, not a dependency-injection
container; no codebase evidence exposes a general public DI API, queue system, scheduler, or
framework-managed event bus.

## Worker-pool boundary

The pool has three deliberately separate owners:

- `crates/ruvyxa_dev_server/src/worker_pool.rs` owns process creation, least-loaded worker
  selection, request/response correlation, timeouts, replacement, streaming backpressure, and
  process shutdown.
- `packages/ruvyxa/runtime/worker-pool.mjs` owns the NDJSON dispatcher, compilation/render caches,
  request execution, invalidation, and worker health snapshots.
- `packages/ruvyxa/runtime/worker-admission.mjs` owns only bounded FIFO admission state: active
  slots, queued waiters, overload counts, release, and close.

Preserve these invariants when changing the boundary: `ping` and `invalidate` bypass render
admission; every successful acquire has exactly one release; waiting work remains FIFO; overflow
returns `RUV1705`; closing admission settles queued work; and stdout contains NDJSON responses only.
Local modules imported by the worker are both package contents and prerender cache inputs. See the
[worker-pool change matrix](12-development-testing.md#worker-pool-change-matrix) before editing one.

## HMR protocol

`HmrTracker` keeps its reverse dependency map per lane — manifest, server, client, and action — so a
server-only edit does not invalidate client work that never depended on it, and a server action
rebuild cannot suppress a same-route client update. The WebSocket wire protocol (`ruvyxa.hmr`,
`protocolVersion: 1`) is versioned: every message carries a monotonically increasing `sequence`, and
the inline browser client (served with the page, not a separate bundle) drops any message whose
sequence it has already applied, so a superseded update can never land after the one that replaced
it. A message is one of `partial` (with `kind` `css`, `client-boundary`, or `server-route`),
`restart`, or `issues`. A CSS update replaces the affected stylesheet in place rather than
reloading; anything the client cannot prove safe — including any client-boundary update the runtime
has not registered a refresh handler for — falls back to `location.reload()`, which remains correct
rather than a failure mode.

## Build lifecycle

Build validates config and graph, compiles route/client code, runs the project worker, prerenders
eligible SSG/ISR/PPR routes, emits site discovery files, records a manifest, and commits staging
output into place. The artifact cache fingerprints relevant inputs and can reuse final prerendered
HTML when `build.prerenderCache` is enabled (the default). Static adapters require generated
prerendered pages.

The bundler also persists a typed artifact task graph for source, resolve, transform, analysis,
chunk-plan, emit, source-map, and manifest computations. Keys include the evaluated configuration
namespace and semantic inputs; dependency edges make affected work explicit. Artifact bytes remain
owned by the existing content-addressed caches, so graph metadata is never accepted as output by
itself. Corrupt, cancelled, or incompatible records are rebuilt and published atomically only after
completion. For release rollback diagnosis, set `RUVYXA_DISABLE_ARTIFACT_CACHE=1`; this bypasses the
task graph without disabling the correctness path or changing emitted artifacts.

Build caches share a soft/hard memory-pressure policy. At pressure, resolver derivations are dropped
first, followed by persisted artifact metadata and least-recently-used compiler memory; source
snapshots and in-flight artifact dependency closures stay pinned. The default native build cache
hard limit is 256 MiB and can be changed with `RUVYXA_BUILD_CACHE_MEMORY_MB`. Eviction changes
latency only: a 1-byte test budget is required to emit the same output as a large budget.

**Previous:** [CLI reference](10-cli.md) · **Next:**
[Development and testing](12-development-testing.md)
