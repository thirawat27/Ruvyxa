# ADR-0001: รื้อสถาปัตยกรรม Ruvyxa ใหม่ — "Rust Engine, TypeScript Kernel, Adapters on a Build Output Contract"

**Status:** Proposed **Date:** 2026-12-08 **Deciders:** เจ้าของ repo (maintainer หลัก) **Scope:**
ทั้งระบบ — `crates/*`, `packages/*`, adapter ทั้ง 11 ตัว **Constraints ที่ผู้ขอกำหนด:** ใช้ภาษาเดิม (Rust +
TypeScript), deploy ได้ทุกปลายทางเดิม (aws, bun, cloudflare, deno, firebase, netlify, node, railway,
render, static, vercel + `ruvyxa-axum`), ต้องพร้อมระดับ production เทียบชั้น Next.js / SvelteKit

---

## 1. Context — ระบบปัจจุบันเป็นอย่างไร (จากการสแกนโค้ด)

### 1.1 ขนาดและรูปทรง

| ส่วน                                          | ขนาด (บรรทัด) | หน้าที่                                                                    |
| -------------------------------------------- | -----------: | ----------------------------------------------------------------------- |
| `crates/ruvyxa_dev_server`                   |       35,143 | Axum host: render pipeline, worker pool, HMR, static, endpoints         |
| `crates/ruvyxa_bundler`                      |       28,802 | oxc compile, resolver, linker, minifier, sourcemap (client)             |
| `crates/ruvyxa_cli`                          |       24,719 | orchestration, build, prerender, client bundle, image, sitemap          |
| `crates/ruvyxa_graph`                        |        5,645 | route discovery, validation, strategy detection                         |
| `crates/ruvyxa_middleware`                   |        4,843 | Tower: CORS, rate limit, route rules, worker host                       |
| `crates/ruvyxa_tui` / `diagnostics` / `axum` |       ~5,800 | terminal UI, error codes, static host crate                             |
| `packages/ruvyxa/runtime/*.mjs`              |       22,266 | **JS compiler ตัวที่สอง**, serverless handler, worker pool, adapter runner |
| `@ruvyxa/core`                               |        6,533 | standalone server (generated program text), server API, types           |
| `@ruvyxa/react`                              |        3,203 | client router, Flight decoder, Link/Image                               |
| `tests/fixtures/*-conformance.json`          |   **47 ไฟล์** | ตารางที่บังคับให้ implementation คู่ต่าง ๆ ตอบเหมือนกัน                           |

### 1.2 ปัญหาเชิงโครงสร้าง (ไม่ใช่ bug รายตัว)

ทุกปัญหาใหญ่ใน `AGENTS.md` มีรูปทรงเดียวกัน: **กฎข้อเดียวถูก implement หลายครั้ง แล้วค่อยมาจับให้ตรงกันทีหลัง**

| สิ่งที่ซ้ำ                                    | Implementation A                                            | Implementation B (+C)                                              |
| ---------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------ |
| Module graph / bundler                   | `ruvyxa_bundler` (Rust) — client bundles                    | `runtime/compiler.mjs` (4,780 บรรทัด) — server bundles, SSG, deploy |
| Source scanner                           | `ruvyxa_bundler::ast`                                       | `runtime/scanner.mjs`                                              |
| Request host                             | Axum + Tower (`dev`/`start`/`preview`)                      | `createHandler` (deploy) + `standalone-server.ts` (self-host)      |
| Route element tree                       | `route_tree_function` (`output.rs`)                         | `routeTreeFunction()` (`entry-templates.mjs`)                      |
| Document assets/hydration                | `client_hydration_script`, `inject_prerender_client_assets` | `documentAssetsPrelude()`                                          |
| Stored-document semantics                | `render_pipeline.rs`                                        | `worker-pool.mjs` + `serverless-handler.mjs`                       |
| Config schema                            | Rust config structs                                         | `config-schema.mjs` + `RuvyxaConfig` type                          |
| CORS / headers / body limit / rate limit | `ruvyxa_middleware`                                         | inline ใน serverless handler / standalone server                   |
| Child-process protocol                   | 6 runner `.mjs` แต่ละตัวมี stdout writer ของตัวเอง              | `worker_pool.rs` NDJSON                                            |

ผลที่ตามมา (มีหลักฐานใน `AGENTS.md` ทั้งหมด):

1. **Dev ≠ Production โดยโครงสร้าง** — dev รันผ่าน Axum + client bundle จาก Rust + server bundle จาก JS
   ส่วน deploy รันผ่าน `createHandler` ทุกครั้งที่เพิ่ม feature ต้องเพิ่มสองที่ และบั๊กที่หนักที่สุด (SSR ที่ deploy แล้วไม่
   hydrate, PPR render ทุก request, body limit ต่างกัน, CORS ต่างกัน) เกิดตรงรอยต่อนี้
2. **ค่าใช้จ่ายในการบำรุงรักษาเติบโตแบบทวีคูณ** — 47 conformance fixtures +
   `check:cross-language-constants`, `check:silent-defaults`, `check:runtime-exports`,
   `check:template-mirrors`, `sync:runtime` ... เป็น "ภาษีของการซ้ำ" ที่ต้องจ่ายทุก feature
3. **Code generation ด้วย string** — standalone server และ entry ถูกสร้างเป็น program text, linker แก้
   ESM ทีละบรรทัด → บั๊กประเภท "bundle ไม่ parse แต่ build ผ่าน" ซ้ำหลายรอบ
4. **IPC แบบ stdio หลายแบบ** — ปัญหา flush/short-write/backpressure ที่ต่างกันตาม OS
5. **Adapter ไม่มี contract ที่เสถียร** — adapter-runner รู้จักภายในเยอะเกินไป, community adapter เคยถูกปิดด้วย
   allowlist

### 1.3 สิ่งที่ "ดีอยู่แล้ว" และต้องเก็บไว้

- oxc pipeline, resolver ที่ผ่านการทดสอบเชิง adversarial, deterministic ordering, derived cache identity
- 47 conformance fixtures — **นี่คือ spec ที่มีค่าที่สุดของโปรเจกต์** ใช้เป็น acceptance test ของระบบใหม่ได้ทันที
- `examples/deploy-smoke` + `scripts/smoke-runtime-adapter.mjs` (รันจริงบน Node/Bun/Deno)
- diagnostics `RUV####`, TUI, `ruvyxa-axum`
- วัฒนธรรม "fixture over promise" และ "test must be seen red"

---

## 2. Decision

**แยกระบบเป็น 3 ชั้นที่แต่ละกฎมีเจ้าของเพียงที่เดียว:**

```
┌────────────────────────────────────────────────────────────────────────┐
│  ruvyxa CLI (TypeScript bin)   dev │ build │ start │ check │ deploy    │
└───────────────┬───────────────────────────────────┬────────────────────┘
                │ N-API (in-process)                │ import
┌───────────────▼──────────────────┐   ┌────────────▼─────────────────────┐
│  RUST ENGINE  (@ruvyxa/engine)   │   │  TS KERNEL  (@ruvyxa/server)      │
│  ทุกอย่างที่ "เกิดตอน build"       │   │  ทุกอย่างที่ "เกิดตอน request"     │
│  • route discovery + validation  │   │  • fetch(Request) → Response      │
│  • ONE module graph (client,     │   │  • routing, rewrites, headers,    │
│    server, react-server, edge)   │   │    CORS, body limits, security    │
│  • oxc transform/link/minify/map │   │  • SSR / RSC / Flight / Actions   │
│  • CSS, images, sitemap          │   │  • ISR / PPR / cache store iface  │
│  • incremental cache + watcher   │   │  • ModuleRunner (dev only)        │
│  • TUI + diagnostics             │   │                                   │
└───────────────┬──────────────────┘   └────────────▲─────────────────────┘
                │ writes                            │ reads
        ┌───────▼───────────────────────────────────┴──────┐
        │  BUILD OUTPUT CONTRACT  .ruvyxa/output/  (v1)     │
        │  manifest.json (JSON Schema, generated from Rust) │
        │  static/  prerendered/  functions/<name>/  meta   │
        └───────┬──────────────────────────────────────────┘
                │ consumed by (pure transforms)
   ┌────────────▼───────────────────────────────────────────────────────┐
   │ Adapters: node bun deno railway render aws │ vercel netlify        │
   │           firebase cloudflare │ static (+ ruvyxa-axum)             │
   └────────────────────────────────────────────────────────────────────┘
```

กฎเหล็ก 4 ข้อ:

1. **Rust ไม่ตอบ HTTP request ของแอป** (ยกเว้น `ruvyxa-axum` ที่เสิร์ฟ static output เท่านั้น)
2. **TypeScript ไม่ bundle/parse/resolve source** — ไม่มี `compiler.mjs`, ไม่มี `scanner.mjs`
3. **dev, `start`, และทุก adapter รัน kernel ตัวเดียวกัน byte-for-byte** — ต่างกันแค่ "shell" ที่แปลง platform
   request เป็น `Request`
4. **ระหว่างสองภาษามีแค่ 2 สะพาน**: N-API (engine API) และ Build Output Contract (ไฟล์บนดิสก์ที่มี schema) —
   ทุก type ข้ามภาษาถูก **generate** จาก Rust (`serde` + `schemars` → JSON Schema → `.d.ts`)
   ไม่มีการเขียนมือสองฝั่ง

---

## 3. Options Considered

### Option A: Incremental hardening (ทำต่อแบบเดิม)

| Dimension        | Assessment                                   |
| ---------------- | -------------------------------------------- |
| Complexity       | Low ต่อ feature, แต่สะสมเป็น High               |
| Cost             | ต่ำตอนนี้ / สูงขึ้นเรื่อย ๆ (ทุก feature จ่าย 2–3 เท่า) |
| Scalability      | จำกัดโดยจำนวนคนที่จำ invariant ได้               |
| Team familiarity | สูงสุด                                         |

**Pros:** ไม่มีความเสี่ยง rewrite, ผู้ใช้ไม่สะเทือน **Cons:** ไม่แก้ต้นเหตุ — fixture ที่ 48, 49, 50 จะตามมา;
dev/prod parity ไม่มีวันเป็น "by construction"

### Option B: Rust Engine + TS Kernel + Build Output Contract (**แนะนำ**)

| Dimension        | Assessment                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Complexity       | High ช่วง migration, Low หลังจากนั้น                                                                                            |
| Cost             | ~3–5 เดือน-คน สำหรับ core (ดู §6) — แต่ลบโค้ดได้ประมาณ 40–50k บรรทัด                                                               |
| Scalability      | เพิ่ม feature ที่เดียว; adapter ใหม่ = transform ไฟล์ ไม่ต้องรู้ภายใน                                                                  |
| Team familiarity | สูง — ใช้ oxc/Rust และ TS เดิม; pattern เดียวกับ Next (SWC/Turbopack via N-API), Vite/Rolldown, SvelteKit (`Server` + `Builder`) |

**Pros:**

- Dev = prod โดยโครงสร้าง (kernel เดียว)
- ลบ fixture ข้ามภาษาไปได้ส่วนใหญ่ — เหลือเฉพาะที่ข้าม contract จริง (route pattern, manifest schema, Flight
  wire)
- ไม่มี NDJSON/stdio protocol หลายแบบ (N-API in-process แทน)
- Edge (Cloudflare/workerd) ได้ kernel เดียวกัน เพราะ kernel เป็น Web-standard `fetch` **Cons:**
- ต้องย้าย request semantics ทั้งหมดจาก Rust (Axum/Tower) มา TS → dev server request path ช้ากว่า Axum
  เล็กน้อย (แต่ production ทุก adapter ใช้ JS อยู่แล้ว — Axum ไม่เคยอยู่บน path ของ deploy)
- N-API บน Deno ต้องใช้ `--allow-ffi`/npm compat; ต้องมี fallback (ดู §5.2)

### Option C: Rust ทุกอย่าง (ฝัง V8/`deno_core` ใน Rust host)

| Dimension        | Assessment               |
| ---------------- | ------------------------ |
| Complexity       | Very High                |
| Cost             | สูงมาก                    |
| Scalability      | ดีเฉพาะ self-host         |
| Team familiarity | ต่ำ (embedding JS engine) |

**Pros:** host เดียวในภาษาเดียว, เร็ว **Cons:** **ผิด constraint** —
Vercel/Netlify/Firebase/Cloudflare/AWS Lambda รัน JS function ไม่ใช่ binary ของเรา → ยังต้องมี JS host
อีกตัวอยู่ดี = กลับไปที่ปัญหาเดิม **ตัดทิ้ง**

### Option D: TS ทุกอย่าง, ลด Rust เหลือ N-API เฉพาะ hot path (แบบ Next.js + SWC ล้วน)

| Dimension        | Assessment                                            |
| ---------------- | ----------------------------------------------------- |
| Complexity       | Medium                                                |
| Cost             | ต้องเขียน resolver/linker/graph ใหม่ใน TS หรือพึ่ง Rolldown |
| Scalability      | ดี                                                     |
| Team familiarity | กลาง                                                  |

**Pros:** ระบบนิเวศ JS plugin ง่าย **Cons:** ทิ้งทรัพย์สินที่ดีที่สุดของโปรเจกต์ (bundler/resolver Rust ที่ผ่าน
adversarial test), เสียจุดขาย "bundler เป็นของเราเอง", performance ตก — **ไม่คุ้ม**

---

## 4. Trade-off Analysis

ประเด็นตัดสินคือ **"ใครเป็นเจ้าของ request semantics"** ทุกปลายทาง deploy ยกเว้น static ต้องรัน JS ดังนั้นถ้า Rust
ถือ request semantics ไว้ด้วย จะมีสอง host เสมอ (Option A) — ซึ่งคือที่มาของบั๊กส่วนใหญ่ Option B ยอมให้ dev
server เสีย performance ของ Axum บน dynamic path เพื่อแลกกับ "สิ่งที่ dev ทดสอบคือสิ่งที่ deploy" ซึ่งเป็นคุณสมบัติที่
Next.js และ SvelteKit ใช้เป็นฐาน

ประเด็นรองคือ **"ใครเป็นเจ้าของ module graph"** ปัจจุบัน JS มี bundler ของตัวเองเพราะ server bundle ต้องรู้
conditions (`react-server`, `node`, `workerd`) — สิ่งนี้แก้ได้ด้วยการทำให้ Rust graph รองรับ **environments**
(แนวคิดเดียวกับ Vite Environment API): graph เดียว, หลาย environment, แต่ละ environment มี
conditions/externals/target ของตัวเอง

---

## 5. Target Design รายละเอียด

### 5.1 Rust Engine (`crates/`)

| Crate ใหม่                 | มาจาก                                               | หมายเหตุ                                                                                                                                                                    |
| ------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ruvyxa_diagnostics`      | คงเดิม                                               |                                                                                                                                                                            |
| `ruvyxa_graph`            | คงเดิม + strategy detection                          | เพิ่ม output เป็น `RouteManifest` ที่ derive `JsonSchema`                                                                                                                       |
| `ruvyxa_bundler`          | ขยาย                                                | **Environments**: `client`, `ssr`, `rsc`, `edge` บน graph เดียว; รับ server bundling จาก `compiler.mjs`; เปลี่ยน linker จาก line-based เป็น AST-based (oxc `Program` → codegen) |
| `ruvyxa_build`            | แยกจาก `ruvyxa_cli` (build/prerender/image/sitemap) | เขียน Build Output Contract; prerender เรียก kernel ผ่าน N-API callback                                                                                                       |
| `ruvyxa_dev`              | ส่วนเล็กของ `ruvyxa_dev_server`                       | watcher, incremental graph, HMR websocket, `fetchModule(id, env)` สำหรับ ModuleRunner — **ไม่มี render, ไม่มี middleware**                                                      |
| `ruvyxa_contract`         | ใหม่                                                 | Rust types ของ config + manifest + diagnostics → `schemars` → JSON Schema → generated `.d.ts`                                                                              |
| `ruvyxa_napi`             | ใหม่                                                 | `napi-rs` binding: `build()`, `createDevEngine()`, `check()`, `routes()`; event stream สำหรับ TUI/log                                                                       |
| `ruvyxa_tui`              | คงเดิม                                               | ถูกเรียกจาก engine เมื่อ stderr เป็น TTY                                                                                                                                        |
| `ruvyxa_axum`             | คงเดิม                                               | ยังเสิร์ฟ static output ได้; อ่าน `_headers` ที่ static adapter เขียน                                                                                                              |
| ~~`ruvyxa_middleware`~~   | ลบ → ย้ายไป kernel                                   |                                                                                                                                                                            |
| ~~`ruvyxa_dev_server`~~   | ลบ ~85% → ส่วนที่เหลือเป็น `ruvyxa_dev`                  |                                                                                                                                                                            |
| ~~`ruvyxa_cli`~~ (binary) | ลดเป็น thin binary ทางเลือก                           | CLI หลักย้ายเป็น TS; binary คงไว้เป็น fallback ที่พูด RPC ตัวเดียว (§5.2)                                                                                                            |

### 5.2 สะพานระหว่างภาษา

1. **N-API (หลัก)** — `@ruvyxa/engine` + `@ruvyxa/engine-<platform>` (แทน `@ruvyxa/cli-*` ห้าตัวเดิม)
   ใช้ได้บน Node และ Bun โดยตรง; Deno 2 ผ่าน npm compat
2. **Engine RPC (fallback)** — binary `ruvyxa-engine` คุยด้วย **protocol เดียว**: length-prefixed
   MessagePack หรือ JSON frames บน stdio, schema generate จาก `ruvyxa_contract`, writer เดียวที่ shared
   — แทน 6 runner ที่มี writer ของตัวเอง
3. **Build Output Contract** — ไฟล์บนดิสก์ (ด้านล่าง)

ไม่มีทางที่สี่ ห้าม Rust สร้าง JavaScript เป็น string ยกเว้นผ่าน oxc codegen

### 5.3 Build Output Contract v1 (`.ruvyxa/output/`)

แรงบันดาลใจ: Vercel Build Output API v3 + SvelteKit `Builder`

```
.ruvyxa/output/
  manifest.json            # $schema: ruvyxa-output-v1.json (generated)
  static/                  # hashed client assets + public/ (immutable)
  prerendered/<route>.html # SSG/ISR seed/PPR shells + .rsc payloads
  functions/
    server/                # ESM bundle: kernel + route modules (env: ssr+rsc)
      index.mjs            # export default { fetch } — ไม่มี bare specifier
    edge/                  # เหมือนกันแต่ env: edge (ไม่มี node:*)
  meta/
    routes.json            # pattern, strategy, revalidate, tags, runtime
    headers.json  redirects.json  rewrites.json
    images.json  i18n.json  security.json
```

- `manifest.json` มี `contractVersion` (เป็น wire contract จึงเป็น literal ได้ ตาม `AGENTS.md`)
- Adapter = `(output: ReadonlyBuildOutput, builder: AdapterBuilder) => Promise<void>` เป็น pure
  transform
- ทุก adapter มี **contract test** ที่ประกอบ output จริงแล้ว import/รัน (สานต่อ
  `tests/deployed-function.ts`)

### 5.4 TS Kernel (`@ruvyxa/server`)

แทน `serverless-handler.mjs` + `standalone-server.ts` + `worker-pool.mjs` + `api-renderer` +
`ssr-renderer` + Rust render pipeline

```ts
export interface Kernel {
  fetch(request: Request, platform: PlatformContext): Promise<Response>
}
export function createKernel(opts: {
  manifest: OutputManifest // generated type
  modules: ModuleLoader // prod: static imports; dev: ModuleRunner
  cache: DocumentStore & TagStore // memory | fs | platform (KV, Blobs, ...)
  rateLimit?: RateLimitStore
  instrumentation?: Instrumentation // OpenTelemetry hooks
}): Kernel
```

Pipeline เดียว (เป็น pure function ต่อ request, ทดสอบด้วย `Request` จริง):

```
normalize → security/body limits → redirects/headers(beforeFiles) → proxy (middleware)
 → static/prerendered lookup → route match → action? → strategy(SSR|SSG|ISR|PPR|CSR|API)
 → render (React SSR / RSC / Flight) → document assets (ตัวเดียว) → cache write → response headers
```

- **Shell ต่อ platform** มีแค่ไม่กี่สิบบรรทัด: node `http` ↔ `Request`, Bun/Deno `serve`, Lambda event,
  Netlify/Vercel/Firebase function signature, Cloudflare `fetch(req, env, ctx)` — `ctx.waitUntil`
  ใช้กับ ISR background revalidation
- standalone server **ไม่ใช่ program text อีกต่อไป** — เป็นโมดูลจริงที่ engine bundle เข้า
  `functions/server/index.mjs`
- `PlatformContext` บอก capability (waitUntil, writable fs, KV) → kernel เลือก ISR mode เอง แทนการแตก
  code path ต่อ adapter

### 5.5 Dev mode

```
browser ──HTTP──▶ TS dev host (Node/Bun) ──▶ Kernel.fetch (เหมือน prod)
   ▲                    │ ModuleRunner.import(id)
   │ HMR ws             ▼
   └──────────── Rust dev engine (in-process via N-API)
                  watcher → incremental graph → transform(id, env) → invalidate
```

- server code ไม่ถูก bundle ใน dev — โหลดทีละโมดูลผ่าน `fetchModule` (แบบ Vite ModuleRunner) → HMR ฝั่ง
  server ทำได้จริง
- client ยังใช้ graph เดียวกัน + React Fast Refresh
- `ruvyxa start` = รัน `functions/server/index.mjs` ผ่าน node shell — **คือ adapter-node** ไม่มี Axum อีก

### 5.6 Public API (คงไว้ ไม่ breaking สำหรับผู้ใช้)

- file conventions `app/` (page, layout, template, loading, error, not-found, route,
  parallel/intercepting routes)
- `ruvyxa.config.ts` keys เดิม (schema generate ใหม่ แต่ shape เดิม), `RUVYXA_PUBLIC_*`,
  `server-only`/`client-only`
- `ruvyxa/server`, `ruvyxa/config`, `@ruvyxa/react` exports
- คำสั่ง CLI เดิมทั้ง 13 คำสั่ง (`test:parity` จะกลายเป็น trivially true และถูก deprecate)
- adapter package names เดิม; adapter API ใหม่ แต่มี shim สำหรับ `AdapterOutput` เดิมหนึ่ง major

### 5.7 สิ่งที่ต้องมีเพื่อ "production-ready ระดับ Next.js / SvelteKit"

ตรงไปตรงมา: Next.js/SvelteKit ไม่ได้ production-ready เพราะสถาปัตยกรรมอย่างเดียว แต่เพราะ (1) contract
เสถียร (2) ทดสอบบนปลายทางจริง (3) ระบบนิเวศ ด้านล่างคือ gate ที่วัดได้ ไม่ใช่คำสัญญา

| ด้าน           | Gate                                                                                                                                                                                                     |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stability     | SemVer + stability levels (stable/experimental) ต่อ API; deprecation อย่างน้อย 1 minor ก่อนลบ; LTS ของ major ก่อนหน้า 12 เดือน                                                                                  |
| Parity        | e2e suite เดียว (Playwright) รันกับ `dev`, `start`, และ **preview deploy จริง** ของ vercel/netlify/cloudflare/firebase ทุก release                                                                            |
| Contract      | JSON Schema ของ config/manifest publish คู่ release; contract test ต่อ adapter                                                                                                                              |
| Performance   | benchmark เทียบ Next/SvelteKit/Astro บนแอปมาตรฐาน: cold build, incremental rebuild, HMR latency, TTFB p50/p99, RPS, cold start บน Lambda/Workers, bundle size — fail CI ถ้าถดถอย >5%                       |
| Observability | OpenTelemetry spans ใน kernel (route, render, cache, action), `instrumentation.ts`, structured logs                                                                                                      |
| Security      | CSP nonce, CSRF/origin check สำหรับ actions, body/Flight limits จากที่เดียว, `cargo audit`/`npm audit` gate, fuzz ของ resolver/Flight decoder/route matcher, security advisory process (มี `SECURITY.md` แล้ว) |
| Reliability   | graceful shutdown, health endpoint, ISR stampede protection (single-flight ต่อ key), cache store interface ที่มี impl สำหรับ Redis/KV/Blobs                                                                   |
| DX            | error overlay, typed routes (`Link href` type-checked จาก manifest), `ruvyxa doctor`, codemod สำหรับ migration                                                                                            |
| Ecosystem     | plugin API (engine hooks: resolve/transform/emit + kernel hooks) ที่ stable; templates; docs en/th                                                                                                         |

---

## 6. Migration Plan (Strangler — ไม่หยุด release)

ใช้ 47 conformance fixtures + `deploy-smoke` + e2e ใหม่เป็น acceptance test ทุกเฟส
ทุกเฟสจบด้วยแบตเตอรี่เต็มใน `AGENTS.md` ผ่าน

| เฟส | งาน                                                                                                                                     | ลบได้                                                                                     | ความเสี่ยง                                    |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------- |
| 0   | `ruvyxa_contract`: generate JSON Schema + `.d.ts` ของ config/manifest; เขียน Build Output Contract v1 spec; e2e Playwright suite บน demo | `config-schema.mjs` ↔ `RuvyxaConfig` fixture                                             | ต่ำ                                          |
| 1   | Rust bundler รองรับ environments `ssr`/`rsc`/`edge`; `adapter-runner` ใช้ output จาก Rust                                                 | `compiler.mjs`, `scanner.mjs`, `entry-templates.mjs` (~7.3k), fixtures กลุ่ม module-*      | **สูง** — React instance dedupe, client refs |
| 2   | `@ruvyxa/server` kernel จาก `serverless-handler.mjs`; standalone server เป็นโมดูลจริง; adapters ย้ายไป contract                             | `standalone-server.ts` program text, stored-document triple impl                         | กลาง                                        |
| 3   | `ruvyxa_napi` + TS CLI + dev host + ModuleRunner; `start` = node shell                                                                  | `ruvyxa_dev_server` ส่วนใหญ่, `ruvyxa_middleware`, `worker-pool.mjs`, NDJSON runners ทั้งหมด | **สูง** — HMR, Windows paths                 |
| 4   | Linker → AST-based codegen; AST-based sourcemap                                                                                         | line-based rewrite + adversarial workaround                                              | กลาง                                        |
| 5   | Production gates §5.7: real-platform preview deploys ใน CI, benchmarks, OTel, fuzzing, LTS policy                                       | —                                                                                        | ต่ำ (แต่ยาว)                                  |

ลำดับนี้ตั้งใจให้ **เฟส 1 มาก่อน** เพราะ module graph ที่สองคือแหล่งบั๊กเงียบที่ใหญ่ที่สุด (SSG พังแบบไม่มี diagnostic)
และเป็นเงื่อนไขของเฟส 2–3

Release mapping ที่เสนอ: เฟส 0–2 ออกใน 1.x (ภายในล้วน ไม่ breaking), เฟส 3–4 เป็น 2.0 (adapter API + CLI
binary packaging เปลี่ยน)

---

## 7. Consequences

**ง่ายขึ้น**

- เพิ่ม feature request-time ที่เดียว (kernel) และมันทำงานทุกปลายทางทันที
- Adapter ใหม่ (community) = transform โฟลเดอร์ + shell ไม่กี่สิบบรรทัด
- ลด CI gate ที่มีไว้จับ drift (`check:cross-language-constants`, `sync:runtime`, `test:parity`, fixture
  ส่วนใหญ่)
- Edge runtime เป็นพลเมืองชั้นหนึ่ง

**ยากขึ้น**

- ต้องดูแล N-API prebuilds 5 แพลตฟอร์ม (มีอยู่แล้วในรูป `cli-*`) และ ABI ของ Bun/Deno
- dev server dynamic path ไม่ได้ throughput ของ Axum (ไม่กระทบ production)
- ช่วง migration มีสองระบบอยู่คู่กัน — ต้องมี feature flag (`RUVYXA_ENGINE=v2`) และรัน e2e ทั้งคู่

**ต้องกลับมาทบทวน**

- ถ้า N-API บน Deno ไม่เสถียรพอ → ใช้ Engine RPC fallback เป็น default บน Deno
- ถ้า linker AST-based ช้ากว่ามาก → พิจารณา Rolldown เป็น linker backend หลัง graph ของเรา (ยังคุม
  resolver/graph เอง)
- Rate limiting บน serverless ต้องมี store ภายนอก — กำหนดเป็น interface ไม่ใช่ built-in memory

---

## 8. Action Items

1. [ ] ตัดสินใจรับ/ปรับ ADR นี้ (โดยเฉพาะ: CLI หลักเป็น TS + N-API vs คง Rust binary เป็นหลัก)
2. [ ] Spike 1 สัปดาห์: Rust bundler สร้าง server bundle (env `ssr`+`rsc`) ให้ `examples/deploy-smoke`
       `/rsc` ผ่านบน Node — พิสูจน์ความเสี่ยงสูงสุดของเฟส 1
3. [ ] Spike 1 สัปดาห์: `napi-rs` binding ของ `build()` ใน Node/Bun/Deno บน Windows + macOS + Linux
4. [ ] เขียน Build Output Contract v1 spec + JSON Schema (`ruvyxa_contract`)
5. [ ] ตั้ง Playwright e2e suite บน `examples/demo` ที่รันได้ทั้ง `dev` และ deployed output
6. [ ] กำหนด benchmark app มาตรฐาน + baseline ของเวอร์ชันปัจจุบันก่อนเริ่มรื้อ
7. [ ] Stability/deprecation/LTS policy ลงใน `docs/en` + `docs/th`
