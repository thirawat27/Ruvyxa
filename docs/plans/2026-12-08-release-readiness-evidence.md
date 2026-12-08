# รายงานหลักฐานความพร้อมก่อนออกรุ่น (2026-12-08)

**ฐาน:** `main` @ `de1c540a` (v1.1.6) + การเปลี่ยนแปลงใน working tree ที่ยังไม่ได้ commit **เครื่องที่ตรวจ:**
Windows 11, Rust 1.100.1, Node 24.22.3, pnpm 12.26.0, Bun 1.4.2, Deno 2.9.6 **วิธีตรวจ:** รันทุกขั้นตอนที่
`.github/workflows/ci.yml` และ `release.yml` รัน ตามลำดับเดียวกัน บนเครื่องนี้ แยก log ต่อขั้น
ไม่ได้อ้างอิงผลจากรอบก่อนหน้า

## ข้อสรุป

**ผ่านทุกขั้นที่รันได้บนเครื่องนี้ (33/33 หลังแก้ 2 จุดที่เจอระหว่างตรวจ)** ยังมี 3 อย่างที่เครื่องนี้พิสูจน์ไม่ได้ — ดู
"สิ่งที่ยังไม่ได้พิสูจน์" — ต้องให้ CI รันก่อน tag

## ผลการตรวจ

### Static gates

| ขั้น                                     | ผล   | หลักฐาน                                                      |
| -------------------------------------- | ---- | ----------------------------------------------------------- |
| `cargo fmt --check`                    | PASS |                                                             |
| `check:cargo-lock`                     | PASS |                                                             |
| `pnpm format:check`                    | PASS | ตรวจซ้ำหลังแก้ไฟล์สุดท้าย                                         |
| `cargo clippy --workspace -D warnings` | PASS |                                                             |
| `cargo test --workspace`               | PASS | 1,312 ผ่าน / 0 ล้ม (5 ignored = benchmark ทั้งหมด มีเหตุผลกำกับ)   |
| `pnpm -r build` / `pnpm -r check`      | PASS |                                                             |
| `pnpm -r test`                         | PASS | 2,023 ผ่าน / 0 ล้ม                                            |
| `pnpm release:validate`                | PASS | รวม lint, knip, gate ข้ามภาษา 36 ค่าคงที่, ratchets             |
| `cargo audit`                          | PASS | 336 crates ไม่มี advisory                                     |
| `pnpm audit --prod --audit-level low`  | PASS | **เดิม FAIL** — แก้แล้ว (ดูด้านล่าง)                              |
| `pnpm audit --audit-level high`        | PASS |                                                             |
| `pnpm pack:smoke`                      | PASS | pack ทุก package, scaffold เทมเพลต, `tsc`, `check`, `parity` |

### End-to-end บน runtime จริง

| ขั้น                                         | ผล   | จำนวน check             |
| ------------------------------------------ | ---- | ----------------------- |
| dev server smoke (`examples/deploy-smoke`) | PASS | 21                      |
| full project flow (`test-full-flow.ps1`)   | PASS | 63 — **เดิม FAIL** แก้แล้ว |
| demo: `check` + `test:parity` + `routes`   | PASS | parity 30 routes        |
| `check --runtime bun` / `--runtime deno`   | PASS |                         |
| adapter node / bun / deno                  | PASS | 13 / 13 / 13            |
| adapter cloudflare (edge, workerd)         | PASS | 9                       |
| demo ทั้งแอปบน adapter node                  | PASS | 19                      |
| adapter railway / render                   | PASS | 13 / 13                 |
| adapter vercel / netlify / aws / firebase  | PASS | 11 ต่อตัว                 |
| adapter static / static ผ่าน `ruvyxa-axum`  | PASS | 5 / 5                   |
| reproducible build (build สองครั้งเทียบไบต์)   | PASS | byte-identical          |

## สิ่งที่เปลี่ยนในรอบนี้และเหตุผล

รายละเอียดอยู่ใน `CHANGELOG.md` หัวข้อ `v1.2.0` สรุป:

| การเปลี่ยน                                      | เหตุผล                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------ |
| อัปเกรด crate 18 ตัว + oxc 0.161 ทั้งสองฝั่ง        | ตามรุ่นล่าสุด; walkdir 3 ปิดช่อง TOCTOU ตอนไล่ไฟล์                               |
| อัปเกรด npm 9 ตัว + pnpm 12.26                  | ตามรุ่นล่าสุดภายใต้ release-age policy เดิมของ repo                            |
| `useRuvyxaLoader` เขียนใหม่ + test ที่ render จริง | oxlint 1.96 พบการเขียน ref ระหว่าง render — ไม่ปลอดภัยใน React 19 concurrent |
| `<Script>` ย้ายการอัปเดต handler ออกจาก render  | เหตุผลเดียวกัน                                                              |
| dev watcher ลงทะเบียน root แบบ canonical       | notify 9 เปลี่ยนรูป path ของ event                                          |
| ตั้ง option ของ serde-saphyr 3 ให้เท่าเดิม         | 3.0 เปลี่ยนชื่อและสลับ default                                                |
| สคริปต์ build/test ถาม `cargo metadata`         | เดิมสมมติ `<repo>/target` — pack และ full-flow ล้มเมื่อย้าย target dir         |
| override `terser ^5.51.3`                     | GHSA-6jpm-p5cq-9q44 ทำให้ `pnpm audit --prod` (gate ของ release.yml) ล้ม   |
| `pnpm check:ratchets`                         | กันไม่ให้ไฟล์ใหญ่โตขึ้นและหนี้ "ต้องตามให้ตรงกัน" เพิ่มขึ้น                              |

## ปัญหาที่พบระหว่างตรวจรอบนี้และแก้แล้ว

1. **`pnpm audit --prod` ล้ม** — `terser@5.50.0` (moderate) มาทาง
   `react-server-dom-webpack → webpack` ซึ่ง Ruvyxa ไม่ได้โหลด แต่ release.yml ใช้ audit นี้เป็น gate ก่อน
   publish จึงจะ **บล็อกการออกรุ่น** แก้ด้วย override แบบเดียวกับ `fast-uri` และ `source-map-js` ที่มีอยู่แล้ว
   ผลหลังแก้: ไม่มีช่องโหว่
2. **`test-full-flow.ps1` หา CLI ไม่เจอ** เมื่อ cargo build ไปที่ target dir อื่น — แก้ให้ถาม cargo ผลหลังแก้:
   63 checks ผ่าน

## รอบที่ 2: สแกนบัคและคอขวดทั้งระบบ แล้วแก้ก่อนออก 1.2.0

ใช้ agent 4 ตัวสแกนแยกกันตามส่วนของระบบ ได้ ~40 ข้อ ผมเปิดโค้ดยืนยันเอง 6 ข้อ และทำให้เกิดซ้ำได้จริง 7 ข้อ
จากนั้นแก้ทั้งระดับสูงและกลาง ทุกข้อมีเทสต์ที่เห็น fail ก่อนแก้ (มีข้อยกเว้นที่ระบุไว้ในรายงานของแต่ละกลุ่ม คือข้อที่เป็นงานด้าน
perf ล้วน) รายการทั้งหมดอยู่ใน `CHANGELOG.md` หัวข้อ v1.2.0

| กลุ่ม             | ข้อสำคัญ                                                                                                                |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| Rust middleware | rate limiter ให้ทุกคนใช้ bucket เดียว, `proxy.handler` ส่ง response ข้าม request, path ที่ส่งเข้า worker                        |
| Rust dev_server | คิว admission รั่ว, SSE ทำ worker ค้าง, render endpoint ไม่ผ่าน admission, ISR ถูกเขียนทับหลัง revalidate                       |
| Rust build      | minifier ทำให้ความหมายโค้ดเปลี่ยน, incremental edge ค้าง, route cache ไม่รู้ว่ามี layout ใหม่, public env, prerender เขียนไฟล์ชนกัน |
| JS runtime      | rewrite ตาม redirect, worker timeout ไม่ยกเลิกงาน, ISR stampede, read-only FS ตอบ 500                                   |
| TS packages     | draft mode ปลอม cookie ได้ (breaking), slow upload, path `//`, collab reconnect storm, router cache                    |

ผลชุดตรวจเต็มหลังแก้: `cargo fmt`, `clippy --all-targets`, `cargo test` (Rust 1,342 ผ่าน, 0 fail, 5
ignored ซึ่งเป็น benchmark), `pnpm -r build/check/test` (JS 2,074 ผ่าน, 0 fail), `lint`, `format:check`,
`check:unused`, `release:validate` และ `pack:smoke` ผ่านทั้งหมด

`scripts/ratchets.json` ถูกตั้งค่าใหม่ให้เท่ากับขนาดปัจจุบันของ 20 ไฟล์ที่โตขึ้นจากการแก้บัคและเทสต์ที่อยู่ในไฟล์เดียวกัน และ
sync-debt เป็น 209 นับจากนี้ตัวเลขเหล่านี้ลดลงได้อย่างเดียว

## สิ่งที่ยังไม่ได้พิสูจน์ (ต้องให้ CI ยืนยันก่อน tag)

| สิ่งที่ขาด                                                            | เหตุผล                                                  | ใครพิสูจน์ได้                                        |
| ----------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------ |
| Linux / macOS lanes                                               | เครื่องนี้เป็น Windows                                      | CI matrix 5 OS                                   |
| Redis stores ของ `@ruvyxa/auth`                                   | Docker daemon ไม่ได้เปิด                                  | CI job `redis-stores`                            |
| deploy ขึ้นแพลตฟอร์มจริง (Vercel, Netlify, Cloudflare, Firebase, AWS) | ไม่มีใน CI ของ repo เลย — smoke รัน artifact ในเครื่องเท่านั้น | ต้อง deploy preview ด้วยมือ หรือทำตาม WS2 ใน roadmap |
| notify 9 กับ `--root` แบบ relative                                 | ไม่มี test อัตโนมัติ (ต้องใช้ file event จริง)                 | ลอง `ruvyxa dev --root examples/demo` แก้ไฟล์ดู HMR |

## ความเสี่ยงที่ควรรู้ก่อนตั้งเลขเวอร์ชัน

- **รอบนี้ไม่มี breaking change ของ public API** — ตาม SemVer ควรเป็น **minor (1.2.0)** ถ้าตั้งใจออก **2.0**
  ควรรวมงานที่ breaking จริง (เช่น สถาปัตยกรรมใน ADR-0001) ไม่ใช่ใช้เลข major กับการอัปเกรด dependency
- `useRuvyxaLoader` มีพฤติกรรมเปลี่ยนเล็กน้อยที่ผู้ใช้อาจเห็น: `loading` เป็น `true` เร็วขึ้นหนึ่ง render หลัง `deps`
  เปลี่ยน (ถูกต้องกว่าเดิม แต่ควรเขียนใน release notes — มีแล้วใน CHANGELOG)
- ปัญหาเชิงโครงสร้างใน ADR-0001 (request host สองชุด, module graph สองชุด) **ยังอยู่ครบ** รอบนี้ทำให้ระบบเดิม
  นิ่งและปลอดภัยขึ้น ไม่ได้แก้ต้นเหตุ — ratchet: 40 ไฟล์เกิน 1,000 บรรทัด, 206 sync-debt comments

## ขั้นตอนที่เจ้าของ repo ต้องทำเอง

เวอร์ชันถูก bump เป็น **1.2.0** แล้วทุก manifest (npm 29 ไฟล์, crate 8 ตัว, เทมเพลต 4 ตัว) และหัว CHANGELOG
เป็น `v1.2.0 (2026-12-08)`

1. ตรวจ diff (`git diff HEAD`) แล้ว commit
2. push branch และรอ CI เขียวครบทุก OS (รวม redis-stores)
3. แนะนำ: deploy `examples/deploy-smoke` ขึ้น preview ของแพลตฟอร์มหลักที่ผู้ใช้ใช้อย่างน้อยหนึ่งครั้งก่อน tag
4. tag `v1.2.0` เพื่อให้ `release.yml` publish
