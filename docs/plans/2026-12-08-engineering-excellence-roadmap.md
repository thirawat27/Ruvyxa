# Ruvyxa Engineering Excellence Roadmap (Master Plan)

> **For agentic workers:** นี่คือ master plan ระดับโปรแกรม ไม่ใช่ task list ที่ลงมือได้ทันที แต่ละ workstream
> (WS) ต้องมี implementation plan ของตัวเองใน `docs/plans/` ก่อนเริ่มงาน แล้วจึงใช้
> superpowers:subagent-driven-development หรือ superpowers:executing-plans ทีละ task

**Goal:** ยกระดับ Ruvyxa จาก "feature ครบแต่ไม่นิ่ง" ไปเป็น framework ที่ปลอดภัยพอใช้ production
โดยวัดผลด้วยตัวเลขที่ตรวจได้ ไม่ใช่ความรู้สึก

**Architecture:** ทำตาม [ADR-0001](2026-12-08-adr-0001-architecture-rebuild.md) (Rust Engine + TS
Kernel + Build Output Contract) แต่**ห่อด้วยระบบคุณภาพก่อน** เพื่อให้การรื้อแต่ละเฟสถูกวัดได้ว่าดีขึ้นจริง
ไม่ใช่แค่เปลี่ยนรูป

**Tech Stack:** Rust (oxc, axum, napi-rs, schemars, cargo-fuzz, proptest, cargo-mutants,
cargo-deny), TypeScript (React 19, Playwright, fast-check, Stryker), GitHub Actions, pnpm

**Spec:**
[docs/plans/2026-12-08-adr-0001-architecture-rebuild.md](2026-12-08-adr-0001-architecture-rebuild.md)

## Global Constraints

- ใช้ Rust + TypeScript เท่านั้น ไม่เพิ่มภาษาที่สาม
- ปลายทาง deploy ทั้ง 11 ตัว (aws, bun, cloudflare, deno, firebase, netlify, node, railway, render,
  static, vercel) และ `ruvyxa-axum` ต้อง deploy ได้ทุกเฟส
- ห้าม breaking public API ใน 1.x: file conventions ใน `app/`, key ของ `ruvyxa.config.ts`, คำสั่ง CLI
  ทั้ง 13 คำสั่ง, export ของ `ruvyxa/*` และ `@ruvyxa/*`
- ทุกกฎใน `AGENTS.md` ยังมีผล โดยเฉพาะ: cache identity ต้อง derive เท่านั้น, ห้าม `localeCompare`, path เป็น
  key ต้องผ่าน `normalized_canonical_path`, ห้ามแปลง failed read เป็น default
- Agent ห้าม `git add`/`commit`/`push` — เจ้าของ repo commit เอง
- Node, Bun, Deno ยังเป็น runtime ที่รองรับทั้งสามตัว

## Baseline (วัดจาก repo ณ 2026-12-08)

| Metric                                                                                     | Baseline  | เป้าหมาย 2.0                          |
| ------------------------------------------------------------------------------------------ | --------- | ------------------------------------ |
| comment ประเภท "mirrors / twin of / must stay in sync" ใน `crates/` + runtime + `@ruvyxa/` | 187       | ≤ 20                                 |
| ไฟล์ที่ไม่ใช่ test ยาวเกิน 1,500 บรรทัด                                                           | 27        | 0 (cap 1,000)                        |
| cross-language conformance fixtures                                                        | 47        | ≤ 8 (เฉพาะที่ข้าม contract)             |
| implementation ของ request host                                                            | 3         | 1                                    |
| module graph / bundler                                                                     | 2         | 1                                    |
| ปลายทาง serverless ที่ deploy จริงใน CI (vercel/netlify/cloudflare/firebase)                  | 0 / 4     | 4 / 4                                |
| browser e2e suite (Playwright)                                                             | ไม่มี       | dev + start + 11 adapters            |
| fuzzing / property / mutation testing                                                      | ไม่มี       | มีใน nightly                          |
| `CODEOWNERS`                                                                               | ไม่มี       | มี                                    |
| npm provenance / signed binaries                                                           | ไม่มี       | มี                                    |
| ความถี่ release (ช่วง ก.ค.–ส.ค.)                                                              | ทุก 3–4 วัน | release train 2 สัปดาห์ + canary รายวัน |
| สัดส่วน commit `feat` : `fix`                                                                | 221 : 55  | วัดเพื่อติดตาม ไม่ตั้งเป้า                   |

มีอยู่แล้วและต้องรักษาไว้: CI matrix 5 OS, CodeQL, `cargo audit`, `pnpm audit`, deploy-smoke บน
Node/Bun/Deno, battery ใน `AGENTS.md`, 47 fixtures (ใช้เป็น acceptance test ระหว่างรื้อ)

## Review Focus

สิ่งที่ spec ไม่ได้พูดถึงตรง ๆ แต่มีแนวโน้มทำร้ายผู้ใช้มากที่สุด แต่ละข้อมีเจ้าของคือ WS ที่ระบุ:

1. **แอปที่ทำงานใน `dev` แต่พังหลัง deploy** → WS2 ต้องรัน e2e suite เดียวกันทั้งกับ `dev` และ deployed output
   และ fail ถ้าผลต่างกัน
2. **npm package ที่ resolver ไม่เคยเจอ** (CJS ปน ESM, `exports` ซ้อน, pnpm symlink, React หลาย
   instance) → WS3 ต้องมี corpus ของ top-200 npm packages ที่ build + import ได้
3. **Windows path / ไฟล์ชื่อ non-ASCII / case-insensitive FS** → WS2 e2e ต้องรันบน `windows-latest`
   ด้วยโปรเจกต์ที่มี path ภาษาไทยและช่องว่าง
4. **อัปเกรดจาก 1.x เป็น 2.0 แล้วพัง** → WS6 ต้องมี upgrade test: scaffold ด้วย 1.x ล่าสุด, อัปเกรด, build,
   e2e ผ่าน
5. **ISR/cache ภายใต้ concurrent load** (stampede, stale ค้าง, cache ข้าม deployment) → WS5 ต้องมี load
   test ที่ยิง request พร้อมกันบน key ที่หมดอายุ แล้วตรวจว่า render เกิดแค่ครั้งเดียว

---

## Workstreams

แบ่งเป็น 7 workstream เรียงตามลำดับ dependency ทุก WS มี "Exit criteria" ที่ตรวจได้ด้วยคำสั่งหรือ CI job

```
WS0 Stabilize ──▶ WS1 Code Health ─┐
      │                            ├──▶ WS3 Architecture (ADR phases) ──▶ WS6 Release 2.0
      └──▶ WS2 Quality Gates ──────┘            ▲
                 WS4 Security ──────────────────┤
                 WS5 Perf & Reliability ────────┘
```

### WS0: Stabilize — หยุดเพิ่มความกว้าง (2 สัปดาห์, เริ่มทันที)

**เหตุผล:** สาเหตุอันดับ 1 ของปัญหาคือทำกว้างเร็วกว่าทำลึก การรื้อสถาปัตยกรรมระหว่างที่ยังเพิ่ม feature คือการยิงเป้าที่ขยับ

- [ ] ประกาศ **feature freeze** ของ 1.x: รับเฉพาะ bug fix, security, และงานใน roadmap นี้
- [ ] สร้าง **maturity matrix** (`docs/en/22-feature-maturity.md` + `docs/th/`): ทุก feature มีระดับ
      `stable` / `beta` / `experimental` พร้อมเงื่อนไขการเลื่อนขั้น (ดู WS6)
  - ข้อเสนอเริ่มต้น: SSR, SSG, API routes, adapter node/static/vercel = `stable`; RSC, PPR, actions,
    cloudflare/netlify/firebase = `beta`; `@ruvyxa/auth`, `database`, `realtime`, content engine =
    `experimental`
- [ ] feature ระดับ `experimental` ต้อง opt-in ผ่าน config (`experimental: { ... }`) และ build ต้องแสดง
      warning — เพิ่ม fixture case ใน `config-surface-conformance.json`
- [ ] เปลี่ยน release เป็น **train ทุก 2 สัปดาห์** + **canary channel** (`npm dist-tag canary`) ทุกวันจาก
      `main`
- [ ] ตั้ง **bug taxonomy** ใน issue template: `dev-prod-parity`, `resolver`, `silent-failure`,
      `platform`, `regression` — เพื่อให้วัดได้ว่า WS ไหนลดบั๊กประเภทไหน

**Exit:** มีเอกสาร maturity matrix ทั้ง en/th, `pnpm release:validate` ผ่าน, canary ออกได้จาก CI

### WS1: Code Health — ทำให้โค้ดอ่านได้ก่อนรื้อ (4 สัปดาห์, คู่ขนานกับ WS2)

**เหตุผล:** ไฟล์ 5,000 บรรทัดรื้อไม่ได้อย่างปลอดภัย ต้องแตกตามรอยต่อที่มีอยู่แล้วก่อน และต้องมี gate ที่ป้องกันไม่ให้โตกลับ

- [ ] **Gate `check:file-size`** (`scripts/check-file-size.mjs`): ไฟล์ใหม่เกิน 1,000 บรรทัด fail;
      ไฟล์เดิมอยู่ใน allowlist ที่บันทึกขนาดปัจจุบันและ **ห้ามโตขึ้น** (ratchet) — allowlist ลดลงได้อย่างเดียว
- [ ] **Gate `check:sync-debt`** (`scripts/check-sync-debt.mjs`): นับ comment แบบ "mirrors / twin of
      / must stay in sync" — fail ถ้าเพิ่มจาก baseline (ratchet ลงอย่างเดียว) ตัวเลขนี้คือ KPI หลักของ WS3
- [ ] แตกไฟล์ตามรอยต่อเดิม **โดยไม่เปลี่ยนพฤติกรรม** (refactor ล้วน, battery เต็มต้องผ่านทุกครั้ง):
  - `crates/ruvyxa_dev_server/src/lib.rs` (5,508) → `config.rs`, `router_table.rs`,
    `project_request.rs`
  - `packages/ruvyxa/runtime/compiler.mjs` (4,780) → `compiler/resolve.mjs`, `compiler/link.mjs`,
    `compiler/entries.mjs` (เตรียมย้ายไป Rust ใน WS3 เฟส 1 — **ทุกไฟล์ใหม่ต้องเพิ่มใน `package.json`
    `files`, `WORKER_RUNTIME_FILES`, standalone-copy tests**)
  - `crates/ruvyxa_bundler/src/resolver.rs` (4,758) → `resolver/{exports,tsconfig,probe}.rs`
  - **ไม่แตก** `render_pipeline.rs`, `worker_pool.rs`, `serverless-handler.mjs`, `worker-pool.mjs` —
    จะถูกลบใน WS3 แตกตอนนี้คือเสียแรง
- [ ] เพิ่ม `.github/CODEOWNERS` แยกเจ้าของ: engine (`crates/`), kernel (`packages/ruvyxa/runtime`,
      `@ruvyxa/core`), adapters, docs
- [ ] ADR process: ย้าย ADR ไป `docs/adr/NNNN-*.md` + template; การตัดสินใจเชิงโครงสร้างทุกครั้งต้องมี ADR

**Exit:** `check:file-size` และ `check:sync-debt` อยู่ใน `pnpm release:validate`; ไฟล์ 3 ตัวข้างบนต่ำกว่า
1,500 บรรทัด; battery เต็มผ่าน

### WS2: Quality Gates — ทดสอบสิ่งที่ผู้ใช้รันจริง (6 สัปดาห์)

**เหตุผล:** test เยอะแต่ไม่ได้ทดสอบจุดที่ผู้ใช้ใช้จริง (สาเหตุข้อ 3) และนี่คือตาข่ายนิรภัยของ WS3

- [ ] **Playwright e2e suite** (`tests/e2e/`) บน `examples/demo` — สถานการณ์เดียวกันรันกับ 3 target:
      `ruvyxa dev`, `ruvyxa start`, deployed output ของ adapter ที่เลือก
  - ครอบคลุม: navigation + hydration, soft nav ผ่าน Flight, server action, API route ทุก method, ISR
    revalidate, PPR shell + stream, `not-found`/`error`, i18n, image, headers/redirects/rewrites,
    CORS, body limit 413
  - assertion หลัก: **"dev, start, และ deploy ให้ผลเดียวกัน"** — รวม status, header ที่กำหนด, DOM หลัง
    hydrate
- [ ] **Real-platform deploy lane** (`.github/workflows/deploy-preview.yml`, nightly + ก่อน release):
      deploy `examples/deploy-smoke` ขึ้น preview จริงของ Vercel, Netlify, Cloudflare, Firebase แล้วรัน
      e2e ชุดย่อย (ต้องใช้ secrets ของบัญชีทดสอบ — เจ้าของ repo ตั้งเอง)
- [ ] **Property testing:** `proptest` ใน Rust + `fast-check` ใน TS สำหรับ route matcher, byte-range
      parser, Flight encode/decode round-trip, path normalization — generator เดียวกันสร้าง case ลง
      fixture เมื่อเจอ counterexample
- [ ] **Fuzzing** (`fuzz/` ด้วย `cargo-fuzz`, nightly 30 นาที/target): `resolver::resolve`,
      `ast::masked_code`, linker (link แล้ว **parse ผลด้วย oxc** ต้องผ่าน), Flight decoder
- [ ] **Mutation testing** (nightly, รายงานไม่ block): `cargo-mutants` บน `ruvyxa_graph` +
      `ruvyxa_bundler::{resolver,ast}`; Stryker บน `@ruvyxa/core/route-match` — ทำให้กฎ "test
      ต้องเคยเห็นสีแดง" เป็นอัตโนมัติ
- [ ] **npm ecosystem corpus** (`tests/ecosystem/`): top-200 package ที่ใช้ใน React app — build เป็น
      client + server แล้ว import ได้ (ครอบคลุม Review Focus #2)
- [ ] **Windows/Unicode project** ใน e2e matrix: path มีภาษาไทยและช่องว่าง (Review Focus #3)

**Exit:** e2e ผ่านบน dev/start/node/bun/deno ใน CI ทุก PR; deploy lane 4/4 เขียวติดต่อกัน 7 วัน;
fuzz/mutation รันใน nightly

### WS3: Architecture — รื้อตาม ADR-0001 (เฟส 0–4, ~6 เดือน)

ต้องมี WS1 + WS2 ก่อน รายละเอียดเฟสอยู่ใน ADR §6 ที่นี่กำหนดแค่ **exit criteria ที่วัดได้** ของแต่ละเฟส:

| เฟส | Exit criteria                                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | `ruvyxa_contract` generate JSON Schema + `.d.ts`; `tests/packages/core/config-schema.test.ts` อ่านจากไฟล์ generate; ไม่มี config type เขียนมือ          |
| 1   | `compiler.mjs` และ `scanner.mjs` ถูกลบ; fixture กลุ่ม `module-*`, `source-scanner`, `entry-composition` ถูกลบหรือเหลือฝั่งเดียว; e2e ผ่านเหมือนเดิม           |
| 2   | `@ruvyxa/server` เป็น request host เดียวของทุก adapter; `standalone-server.ts` ไม่มี program text; `stored-document-conformance` เหลือ 1 implementation |
| 3   | `ruvyxa_dev_server` + `ruvyxa_middleware` ถูกลบ (เหลือ `ruvyxa_dev`); `ruvyxa start` = adapter-node; ไม่มี NDJSON runner                              |
| 4   | linker เป็น AST-based; adversarial suite ใน `linker.rs` ผ่านโดยไม่มี line-rewrite path                                                                |

**KPI ตลอด WS3:** `check:sync-debt` ลดจาก 187 → ≤ 20, fixture ข้ามภาษา 47 → ≤ 8, ทุกเฟส e2e ไม่ถดถอย

แต่ละเฟสต้องมี implementation plan แยก (`docs/plans/YYYY-MM-DD-ws3-phaseN-*.md`) และเริ่มด้วย spike 1
สัปดาห์ที่ ADR §8 ระบุ

### WS4: Security & Supply Chain (คู่ขนาน, 4 สัปดาห์)

- [ ] **Threat model** (`docs/adr/` + `SECURITY.md`): ขอบเขต server/client, env ส่วนตัว, server
      actions (CSRF/origin), Flight payload, path traversal, adapter ที่ไม่น่าไว้ใจ
- [ ] `cargo-deny` (licenses, bans, duplicate versions, advisories) เพิ่มใน `security.yml`
- [ ] **npm provenance** (`npm publish --provenance`) + **SLSA build provenance** สำหรับ binary ใน
      `release.yml`; sign binary ของ `@ruvyxa/cli-*`
- [ ] **CSP nonce** ที่ kernel ใส่ให้ทุก inline script (hydration bootstrap) — เพิ่ม fixture ก่อนแก้
- [ ] security regression suite: ทุก CVE/advisory ที่เคยแก้ต้องมี test ที่ชื่ออ้างถึง advisory

**Exit:** `security.yml` มี cargo-deny; release ออกพร้อม provenance; threat model ถูก review

### WS5: Performance & Reliability (เริ่มพร้อม WS2, วัดต่อเนื่อง)

- [ ] **Benchmark suite มาตรฐาน** ต่อยอด `ruvyxa bench` + `build-bench-contract.json`:
      แอปเดียวกันเขียนบน Ruvyxa, Next.js, SvelteKit, Astro วัด cold build, incremental rebuild, HMR
      latency, TTFB p50/p99, RPS, cold start (Lambda/Workers), JS ที่ส่งให้ browser
- [ ] **บันทึก baseline ของ 1.1.x ก่อนเริ่ม WS3** — ไม่มี baseline = พิสูจน์ไม่ได้ว่ารื้อแล้วดีขึ้น
- [ ] **Perf gate**: CI fail เมื่อถดถอย > 5% (รันบน runner ที่คงที่ ไม่ใช่ shared)
- [ ] **ISR single-flight + load test** (Review Focus #5): request พร้อมกัน 200 ตัวบน key ที่ stale ต้อง
      render 1 ครั้ง
- [ ] **OpenTelemetry** spans ใน kernel (route, render, cache hit/miss, action) +
      `instrumentation.ts`
- [ ] graceful shutdown + `/__ruvyxa/health` ทุก self-hosted adapter (มี health endpoint แล้วใน Axum —
      ต้องอยู่ใน kernel)

**Exit:** dashboard benchmark เผยแพร่ทุก release; perf gate อยู่ใน CI; load test ผ่าน

### WS6: Release 2.0 & Long-term Policy

- [ ] **Stability policy** (`docs/*/19-release-readiness-playbook.md`): SemVer เข้ม, deprecation
      อย่างน้อย 1 minor พร้อม runtime warning, LTS ของ major ก่อนหน้า 12 เดือน
- [ ] **เงื่อนไขเลื่อน maturity:** `beta` → `stable` ต้อง (1) มี e2e บนทุก adapter ที่รองรับ (2) ไม่มี bug
      `dev-prod-parity` เปิดอยู่ 30 วัน (3) docs en/th ครบ
- [ ] **Upgrade test** (Review Focus #4): scaffold ด้วย 1.x ล่าสุด → อัปเกรด → build → e2e ผ่าน ใน
      `pack:smoke`
- [ ] codemod `npx ruvyxa migrate 2` สำหรับ adapter API ใหม่
- [ ] 2.0 release candidate อย่างน้อย 4 สัปดาห์บน canary ก่อน stable

**Exit:** 2.0 stable ออกพร้อม LTS ของ 1.x, KPI ทุกตัวในตาราง baseline ถึงเป้า

---

## Timeline (ประมาณการ — ขึ้นกับจำนวนคน)

| ไตรมาส  | งานหลัก                                                   | Milestone                                     |
| ------- | -------------------------------------------------------- | --------------------------------------------- |
| Q1 2027 | WS0, WS1, WS2, WS4, baseline ของ WS5, WS3 เฟส 0 + spikes | 1.2: freeze + gates + e2e                     |
| Q2 2027 | WS3 เฟส 1–2, WS5 perf gate                               | 1.3: engine-built server bundles, kernel เดียว |
| Q3 2027 | WS3 เฟส 3–4, WS6 policy + codemod                        | 2.0-rc บน canary                              |
| Q4 2027 | ทำ maturity ให้ถึงขั้น, deploy lane, LTS                     | 2.0 stable + 1.x LTS                          |

## สิ่งที่ "ดีที่สุดในงาน software engineering" หมายถึงในแผนนี้

ไม่ได้หมายถึง tool ที่ใหม่ที่สุด แต่หมายถึง 5 คุณสมบัติที่ตรวจได้:

1. **Single source of truth** — ทุกกฎมีเจ้าของที่เดียว (วัดด้วย `check:sync-debt`)
2. **Test what ships** — สิ่งที่ทดสอบคือสิ่งที่ deploy จริง (วัดด้วย e2e บน deployed output + deploy lane)
3. **Fail loud** — ไม่มีความล้มเหลวเงียบ (มีอยู่แล้ว: `check:silent-defaults`)
4. **Ratchets, not promises** — คุณภาพดีขึ้นได้ทางเดียว เพราะ gate ไม่ยอมให้ถอยหลัง
5. **Measured claims** — ทุกคำว่า "เร็วกว่า/เสถียรกว่า" มีตัวเลขกำกับ (benchmark + baseline)
