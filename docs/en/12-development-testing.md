# Development and testing

> **Tutorial goal:** set up a contributor loop and choose the smallest test that proves a change.
> **Start from:** the boundary map in [Architecture](11-architecture.md). **Checkpoint:** run the
> narrowest relevant check before choosing a broader repository gate.

## Framework contributor setup

This is a Rust workspace plus pnpm workspace. Install the declared Node version and pnpm, then use a
Rust toolchain compatible with the locked workspace.

```bash
pnpm install
cargo fmt --all -- --check
cargo test --workspace --locked
cargo clippy --workspace --locked -- -D warnings
pnpm -r build
pnpm -r check
pnpm -r test
pnpm lint
pnpm format:check
pnpm check:unused
pnpm release:validate
pnpm pack:smoke
pnpm smoke:installed
```

`pnpm smoke:installed` then uses those tarballs as a user would: it installs them outside the
repository, scaffolds the four starters, and drives every CLI command, the forms, the API, a live
edit, and a burst of requests. `--adapters` also deploys to every adapter and compiles
`ruvyxa adds axum`; `--npm 2.0.1` tests a published version instead, which is the check to run after
a release.

`pnpm release:validate` is the umbrella gate: it runs `lint` and then the individual repository
checks — package metadata, the release publish plan, `oxc` lockstep, Markdown links, repository
paths named in source comments, doc-comment attachment, silent defaults, cross-language constants,
template mirrors, adapter sync, and Knip. Run the narrower one directly while iterating; the
per-check triggers are listed in the repository guide [`AGENTS.md`](../../AGENTS.md).

The Rust crates are not published, with one exception: `crates/ruvyxa_axum` is `ruvyxa-axum` on
crates.io, the crate `ruvyxa adds axum` writes into a project's `Cargo.toml`, and it moves in the
same release as the npm packages because `scripts/bump-version.mjs` rewrites every `Cargo.toml`
under `crates/`. Publishing it is a manual step after the npm release, from the tagged commit:

```bash
cargo package -p ruvyxa-axum --locked
cargo publish -p ruvyxa-axum --locked
```

It depends on nothing else in the workspace, which is what keeps that a single command — a workspace
crate added as a dependency would have to be published first, with everything it depends on.

A version with a hyphen, such as `2.0.0-next.0`, is published under the npm tag `next`, and
`npm install ruvyxa` keeps fetching the last finished release. To try one:

```bash
npm create ruvyxa@next my-app
```

A published version cannot be replaced. To undo a release, point `latest` back at the previous
version for every package, then release a fix under a new number:

```bash
npm dist-tag add ruvyxa@1.1.6 latest
npm dist-tag add create-ruvyxa@1.1.6 latest
```

For the broad fixture, use the exact commands established by the repository guide:

```bash
cargo run -p ruvyxa_cli -- check --root examples/demo
cargo run -p ruvyxa_cli -- test:parity --root examples/demo
```

## Test layers

Rust tests live with the relevant crate and cover CLI/graph/bundler/server behavior. Package tests
run through Node's built-in test runner; package manifests point at `tests/packages/**` or
package-local tests. `@ruvyxa/react` has tests for the client router. Application code needs no test
package: an action or a loader is a function a unit test calls directly; see
[recipe 7](21-practical-recipes.md#7-test-server-primitives-without-a-running-server).

The current repository has CI workflows at `.github/workflows/ci.yml` and
`.github/workflows/release.yml`. Do not claim an individual job's exact command without reading the
workflow at the revision you are changing; workflows can evolve independently of package scripts.

## Worker-pool change matrix

| Change                                    | Primary owner                                    | Focused proof                                                                               |
| ----------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Admission, fairness, queue bounds, close  | `runtime/worker-admission.mjs`                   | `node --test tests/packages/ruvyxa/worker-admission.test.mjs`                               |
| Node dispatch, rendering, cache, protocol | `runtime/worker-pool.mjs`                        | `node --test tests/packages/ruvyxa/worker-pool.test.mjs`                                    |
| Process selection, replacement, transport | `crates/ruvyxa_dev_server/src/worker_pool.rs`    | `cargo test -p ruvyxa_dev_server worker_pool --locked`                                      |
| Runtime files or imports                  | package manifest, pack smoke, CLI artifact cache | `node --test tests/packages/ruvyxa/worker-runtime-contract.test.mjs` then `pnpm pack:smoke` |

Run the row that owns the changed behavior first, then `pnpm --filter ruvyxa test` and the relevant
Rust crate tests. A new local import from `worker-pool.mjs` must be published by
`packages/ruvyxa/package.json` and fingerprinted by `crates/ruvyxa_cli/src/artifact_cache.rs` so an
installed CLI can load it and prerendering cannot reuse stale output. Keep protocol changes additive
when possible and update both Rust serde types and Node tests when a field changes.

## Definition of done

For a public framework change, update the Rust/TypeScript contract, tests, templates where
applicable, and both language editions in `docs/`. Run the narrowest relevant test during iteration,
then the broader checks above before handoff. Do not commit generated `.ruvyxa/`, `dist/`,
`target/`, `node_modules/`, or package smoke directories.

**Previous:** [Architecture](11-architecture.md) · **Next:** [Security](13-security.md)
