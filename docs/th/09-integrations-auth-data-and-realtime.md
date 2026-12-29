# การเชื่อมต่อ: authentication, data, realtime และ adapter

> **เป้าหมายของ tutorial:** เชื่อมต่อความสามารถของแอปเข้ากับ framework โดยไม่สมมติ infrastructure ที่ไม่มี
> **เริ่มจาก:** นโยบาย route ใน [Request pipeline](08-request-pipeline.md) **Checkpoint:** เลือก
> integration หนึ่งอย่าง สร้าง flow ที่เล็กที่สุด และทดสอบ failure path ด้วย

## Authentication

Ruvyxa ไม่มีแพ็กเกจ authentication ของตัวเอง ให้ใช้ไลบรารีที่มีคนดูแลหรือ identity provider ของคุณ ผ่านส่วนที่
framework มีให้:

- `app/api/auth/[...path]/route.ts` สำหรับ HTTP endpoint ของไลบรารี โดย route handler รับ `Request`
  มาตรฐานและคืน `Response`
- `cookies()` ใน server component, loader หรือ action เพื่ออ่าน session
- `proxy.handler` เพื่อปฏิเสธคำขอก่อน render หน้า และให้ตรวจ session ซ้ำตรงจุดที่อ่านข้อมูล เพราะ proxy ป้องกันพาธ
  ไม่ได้ป้องกันข้อมูล

เก็บ secret ไว้ใน environment variable ที่ไม่เปิดเผย และตรวจใน `register()`
ดู[ตัวอย่างที่ 8](21-practical-recipes.md)

## Database

Ruvyxa ไม่มีชั้นฐานข้อมูลของตัวเอง ให้เรียก ORM หรือ driver จากโมดูลที่ขึ้นต้นด้วย `import 'server-only'` และตรวจ
environment ใน `register()` ดู[ตัวอย่างที่ 8](21-practical-recipes.md) migration และ backup เป็นหน้าที่ของแอป

## Realtime และ adapter

> **ตัดสินใจเรื่อง hosting ก่อนจะสร้างงานบนสิ่งนี้** transport ทั้งสองตัวต้องการโปรเซสที่อยู่ยาว เพื่อถือ WebSocket ไว้
> จึงถูกให้บริการโดย `ruvyxa dev`, `ruvyxa start` และ `ruvyxa preview` เท่านั้น — และไม่มี build artifact
> ตัวไหนให้บริการได้เลย ไม่ใช่ serverless function และไม่ใช่ standalone server ที่ adapter node, bun, deno,
> railway และ render สร้างออกมา ซึ่งพูด HTTP ธรรมดาโดยไม่มีทาง upgrade `ruvyxa dev` จะพิมพ์บรรทัดระบุ
> capability กับ path ของมัน, `ruvyxa build` รายงาน `RUV2205` ระบุ endpoint ที่ทุก adapter build จะไม่มี และ
> `ruvyxa test:parity` รายงานช่องว่างนี้ — แต่การเปลี่ยน transport ทีหลังคือการเขียนแอปใหม่ ไม่ใช่การแก้ config

`realtime: true` ใน `ruvyxa.config.ts` เปิด transport (`path`, `heartbeatMs` และ `capacity` คือ option
ของมัน type คือ `RealtimeConfig`) config ไม่ตัดสินอะไรเรื่อง deployment: target ไหนให้บริการ socket
ได้เป็นเรื่องของ host ที่ให้บริการมัน จึงไม่มี build ใดถูกปฏิเสธ deployment ที่พึ่ง socket นี้ต้องรัน `ruvyxa start`
เป็นโปรเซสของมัน `@ruvyxa/realtime/client` export `createRealtimeClient`; จำกัด active channel ที่ 16 และ
reconnect ด้วย bounded exponential backoff

```ts
import { config } from 'ruvyxa/config'

export default config({ realtime: true })
```

## Real-time collaboration

`collab: true` serve collaboration room แบบสองทางที่ `/__ruvyxa/collab` (`path` และ `heartbeatMs` คือ
option ของมัน type คือ `CollabConfig`) มันมีรูปแบบการ deploy เหมือน `realtime`: ให้บริการโดย Axum host และทุก
adapter build รายงานเป็น `RUV2205`

```ts
import { config } from 'ruvyxa/config'

export default config({ collab: true })
```

room หนึ่งมี state สองแบบ ซึ่งตั้งใจให้ทำงานต่างกัน:

| State        | เก็บไว้นานแค่ไหน     | ความหมาย                                    |
| ------------ | ----------------- | ------------------------------------------- |
| Presence     | เท่าอายุ connection | แทนที่ทั้งก้อน และถูกทิ้งเมื่อ peer ออกจากห้อง         |
| Shared state | เท่าอายุ room       | last-writer-wins ต่อ key โดย server เป็นผู้ลำดับ |

server เป็นผู้ลำดับเพียงผู้เดียว ดังนั้น "last writer" หมายถึง "frame สุดท้ายที่มาถึง process" ไม่มีนาฬิกาฝั่ง client
เข้ามาเกี่ยว และ peer สองตัวที่เขียน key เดียวกันจะได้ผู้ชนะตัวเดียวกัน **shared state ไม่ใช่ CRDT** การเขียน key
เดียวกันพร้อมกันจะไม่ merge; ตัวที่มาทีหลังทับตัวก่อนหน้า ถ้าต้องการให้การแก้ไขพร้อมกันอยู่รอดทั้งคู่ ให้แตกเอกสารออกเป็นหลาย
key

`@ruvyxa/realtime/react` export `CollabProvider`, `usePresence`, `useSharedState`, `useCollabRoom`
และ `useCollabClient` หนึ่ง provider เป็นเจ้าของหนึ่ง socket; hook อ่านผ่าน `useSyncExternalStore`

```tsx
import { CollabProvider, usePresence, useSharedState } from '@ruvyxa/realtime/react'

function Editor() {
  const others = usePresence({ cursor: [x, y], name: 'Ada' })
  const [title, setTitle] = useSharedState('title', 'Untitled')
  return (
    <>
      <input value={title} onChange={(event) => setTitle(event.target.value)} />
      {others.map((peer) => (
        <Cursor key={peer.id} state={peer.state} />
      ))}
    </>
  )
}

export default function Page() {
  return (
    <CollabProvider room="doc:1">
      <Editor />
    </CollabProvider>
  )
}
```

`@ruvyxa/realtime/collab` export `createCollabClient` สำหรับใช้งานโดยไม่มี React

room เป็น process-local และ ephemeral: ไม่มี storage และจะถูกทิ้งเมื่อ peer สุดท้ายออก server สองตัวหลัง load
balancer จะเป็นเจ้าของ room คนละชุดที่ไม่รู้จักกัน ดังนั้น deployment ที่ใช้ collaboration ต้อง pin peer ของ room
เดียวกันไว้ที่ process เดียว ข้อมูลที่ต้องอยู่รอดหลัง peer สุดท้ายออกให้บันทึกผ่าน loader หรือ Server Action

ขีดจำกัดที่ server บังคับ: 64 peer และ 256 shared-state key ต่อ room, 1024 room ต่อ process, 32 key
ต่อการเขียนหนึ่งครั้ง, 32 KiB ต่อ frame และ 120 frame ต่อวินาทีต่อ connection connection ที่เกิน frame budget
จะถูกปิด ส่วน peer ที่ตามหลัง broadcast buffer ของ room จะได้รับ `resync` แล้ว reconnect เพื่อรับ snapshot ใหม่

มี first-party adapter package สำหรับ Node, Bun, Deno, static, Vercel, Netlify, Cloudflare, Railway,
Render, Firebase และ AWS เลือก build ด้วย `npm run build -- --adapter <name>` หรือ config `adapter`; ดู
[Deploy, run และ operate](15-deploy-run-and-operate.md)

**ก่อนหน้า:** [Request pipeline](08-request-pipeline.md) · **ถัดไป:** [CLI reference](10-cli.md)
