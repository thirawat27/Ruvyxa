# Integrations: authentication, data, and adapters

> **Tutorial goal:** connect an application concern to the framework without assuming unsupported
> infrastructure. **Start from:** route policy in [Request pipeline](08-request-pipeline.md).
> **Checkpoint:** choose one integration, implement its smallest flow, and test the failure path
> too.

## Authentication

Ruvyxa ships no authentication package. Use a maintained library, or your identity provider, through
the pieces the framework does have:

- `app/api/auth/[...path]/route.ts` for its HTTP endpoints; a route handler receives a standard
  `Request` and returns a `Response`.
- `cookies()` in a server component, loader, or action to read the session.
- `proxy.handler` to refuse a request before a page renders. Check the session again where the data
  is read: the proxy protects a path, not a query.

Keep its secret in a private environment variable and check it in `register()`; see
[recipe 8](21-practical-recipes.md#8-add-release-controls-that-fail-early).

## Database

Ruvyxa ships no database layer. Call your ORM or driver from a module that starts with
`import 'server-only'`, and check its environment in `register()`; see
[recipe 8](21-practical-recipes.md#8-add-release-controls-that-fail-early). Migrations and backups
are your application's.

## Realtime

Ruvyxa serves no application WebSocket. Connect clients to a WebSocket service or to a process of
your own, and publish to it from the server action that made the change. The socket `ruvyxa dev`
opens is for hot reload only.

## Adapters

First-party adapter packages exist for Node, Bun, Deno, static, Vercel, Netlify, Cloudflare,
Railway, Render, Firebase, and AWS. Build selection is `npm run build -- --adapter <name>` or config
`adapter`; see [Deploy, run, and operate](15-deploy-run-and-operate.md).

**Previous:** [Request pipeline](08-request-pipeline.md) · **Next:** [CLI reference](10-cli.md)
