# Development และ testing

> **เป้าหมายของ tutorial:** ตั้ง contributor loop และเลือก test ที่เล็กที่สุดซึ่งพิสูจน์การเปลี่ยนแปลงได้ **เริ่มจาก:**
> boundary map ใน [Architecture](11-architecture.md) **Checkpoint:** รัน check
> ที่แคบที่สุดซึ่งเกี่ยวข้องก่อนเลือก repository gate ที่กว้างขึ้น

## การตั้งค่าสำหรับ framework contributor

นี่คือ Rust workspace พร้อม pnpm workspace ติดตั้ง Node version และ pnpm ที่ประกาศไว้ จากนั้นใช้ Rust toolchain
ที่เข้ากับ locked workspace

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

จากนั้น `pnpm smoke:installed` จะใช้ tarball ชุดนั้นแบบผู้ใช้จริง: ติดตั้งนอก repository, สร้าง starter ทั้งสี่
แล้วลองทุกคำสั่งของ CLI, ฟอร์ม, API, การแก้ไฟล์ขณะรัน `dev` และ request จำนวนมากพร้อมกัน ใส่ `--adapters` เพื่อ
deploy ไปทุก adapter และ compile `ruvyxa adds axum` ด้วย ส่วน `--npm 2.0.1` จะทดสอบรุ่นที่ publish แล้วแทน
ใช้ตรวจหลังปล่อยรุ่น

`pnpm release:validate` คือ gate ตัวครอบ: มันรัน `lint` แล้วตามด้วย repository check แต่ละตัว — package
metadata, release publish plan, `oxc` lockstep, Markdown link, path ของ repository ที่ถูกอ้างใน source
comment, doc-comment attachment, silent default, cross-language constant, template mirror, adapter
sync และ Knip ระหว่างทำงานให้รันตัวที่แคบกว่าโดยตรง; เงื่อนไขว่าควรรันตัวไหนเมื่อใด อยู่ใน repository guide
[`AGENTS.md`](../../AGENTS.md)

เวอร์ชันที่มีขีด เช่น `2.0.0-next.0` จะ publish ใต้ npm tag `next` ส่วน `npm install ruvyxa`
ยังได้รุ่นสมบูรณ์ล่าสุดเหมือนเดิม วิธีลองคือ:

```bash
npm create ruvyxa@next my-app
```

เวอร์ชันที่ publish แล้วแทนที่ไม่ได้ ถ้าต้องย้อนกลับ ให้ชี้ `latest` ของทุก package กลับไปรุ่นก่อน แล้วออกตัวแก้ด้วยเลขใหม่:

```bash
npm dist-tag add ruvyxa@1.1.6 latest
npm dist-tag add create-ruvyxa@1.1.6 latest
```

สำหรับ broad fixture ให้ใช้คำสั่งที่ repository guide กำหนดไว้ตรงตัว:

```bash
cargo run -p ruvyxa_cli -- check --root examples/demo
cargo run -p ruvyxa_cli -- test:parity --root examples/demo
```

## Test layer

Rust test อยู่กับ crate ที่เกี่ยวข้องและครอบคลุม CLI/graph/bundler/server behavior package test รันผ่าน Node
built-in test runner; package manifest ชี้ไปที่ `tests/packages/**` หรือ package-local test
`@ruvyxa/react` มี test สำหรับ client router ส่วนโค้ดของแอปไม่ต้องใช้แพ็กเกจเทสต์ เพราะ action และ loader
เป็นฟังก์ชันที่ unit test เรียกตรงได้ ดู [ตัวอย่างที่ 7](21-practical-recipes.md)

repository ปัจจุบันมี CI workflow ที่ `.github/workflows/ci.yml` และ `.github/workflows/release.yml`
อย่ากล่าวอ้าง command ของ job รายตัวโดยไม่อ่าน workflow ใน revision ที่กำลังแก้ เพราะ workflow เปลี่ยนแยกจาก
package script ได้

## Worker-pool change matrix

| สิ่งที่เปลี่ยน                                  | เจ้าของหลัก                                        | การพิสูจน์แบบเจาะจง                                                                             |
| ----------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Admission, fairness, queue bound, close   | `runtime/worker-admission.mjs`                   | `node --test tests/packages/ruvyxa/worker-admission.test.mjs`                                |
| Node dispatch, rendering, cache, protocol | `runtime/worker-pool.mjs`                        | `node --test tests/packages/ruvyxa/worker-pool.test.mjs`                                     |
| Process selection, replacement, transport | `crates/ruvyxa_dev_server/src/worker_pool.rs`    | `cargo test -p ruvyxa_dev_server worker_pool --locked`                                       |
| Runtime file หรือ import                   | package manifest, pack smoke, CLI artifact cache | `node --test tests/packages/ruvyxa/worker-runtime-contract.test.mjs` แล้วรัน `pnpm pack:smoke` |

เริ่มจากแถวที่เป็นเจ้าของ behavior ที่เปลี่ยน จากนั้นรัน `pnpm --filter ruvyxa test` และ Rust crate test ที่เกี่ยวข้อง
local import ใหม่จาก `worker-pool.mjs` ต้องถูก publish โดย `packages/ruvyxa/package.json` และ
fingerprint โดย `crates/ruvyxa_cli/src/artifact_cache.rs` เพื่อให้ CLI ที่ติดตั้งแล้ว load ได้ และ prerender
ไม่ reuse output เก่า หากเป็นไปได้ให้เปลี่ยน protocol แบบ additive และ update ทั้ง Rust serde type กับ Node
test เมื่อ field เปลี่ยน

## Definition of done

สำหรับ public framework change ให้ update Rust/TypeScript contract, test, template เมื่อเกี่ยวข้อง
และเอกสารทั้งสองภาษาใน `docs/` รัน test ที่แคบที่สุดระหว่าง iteration แล้วรัน check ที่กว้างขึ้นด้านบนก่อนส่งมอบ ห้าม
commit generated `.ruvyxa/`, `dist/`, `target/`, `node_modules/` หรือ package smoke directory

**ก่อนหน้า:** [Architecture](11-architecture.md) · **ถัดไป:** [Security](13-security.md)
