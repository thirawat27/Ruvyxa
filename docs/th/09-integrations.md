# การเชื่อมต่อ: authentication, data และ adapter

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

## Realtime

Ruvyxa ไม่ให้บริการ WebSocket ของแอป ให้ client ต่อกับบริการ WebSocket หรือโปรเซสของคุณเอง แล้ว publish จาก
server action ที่เปลี่ยนข้อมูล socket ที่ `ruvyxa dev` เปิดไว้ใช้กับ hot reload เท่านั้น

## Adapter

มี first-party adapter package สำหรับ Node, Bun, Deno, static, Vercel, Netlify, Cloudflare, Railway,
Render, Firebase และ AWS เลือก build ด้วย `npm run build -- --adapter <name>` หรือ config `adapter`; ดู
[Deploy, run และ operate](15-deploy-run-and-operate.md)

**ก่อนหน้า:** [Request pipeline](08-request-pipeline.md) · **ถัดไป:** [CLI reference](10-cli.md)
