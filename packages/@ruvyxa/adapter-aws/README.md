<p align="center">
  <a href="https://github.com/thirawat27/Ruvyxa">
    <img src="https://raw.githubusercontent.com/thirawat27/Ruvyxa/main/assets/branding/ruvyxa.png" alt="Ruvyxa" width="140" height="140" />
  </a>
</p>

<h1 align="center">@ruvyxa/adapter-aws</h1>

<p align="center">
  Full-stack AWS adapter targeting the official Amplify Hosting deployment specification. Amplify<br/>
  builds auto-select it through <code>AWS_APP_ID</code> and receive<br/>
  <code>.amplify-hosting/static</code>, <code>.amplify-hosting/compute/default</code>, and<br/>
  <code>deploy-manifest.json</code>.
</p>

> **Experimental in 2.0.** Every release builds this output and runs it locally the way AWS Amplify
> would. Version 2.0 has not been deployed to AWS Amplify itself yet. Try a preview deployment
> first, and [report what differs](https://github.com/thirawat27/Ruvyxa/issues).

<p align="center">
  <a href="https://www.npmjs.com/package/@ruvyxa/adapter-aws"><img src="https://img.shields.io/npm/v/@ruvyxa/adapter-aws?style=flat-square" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@ruvyxa/adapter-aws"><img src="https://img.shields.io/node/v/@ruvyxa/adapter-aws?style=flat-square&label=node" alt="Supported Node version" /></a>
  <img src="https://img.shields.io/badge/license-Apache%202.0-green?style=flat-square" alt="License" />
</p>

---

```ts
import { aws } from '@ruvyxa/adapter-aws'
import { config } from 'ruvyxa/config'

export default config({ adapter: aws() })
```

The compute server listens on Amplify's required port 3000, stores runtime ISR refreshes under
`/tmp`, and supports SSR, SSG, CSR, ISR, PPR, and API routes. AWS credentials and Amplify app
creation remain AWS responsibilities.

## Client identity behind a proxy

The generated server believes `X-Forwarded-For` and `X-Real-IP` only from a connection whose peer is
loopback or listed in `security.trustedProxyIps`. From any other peer both headers are dropped
before the request is routed, because nothing in front of the server overwrote them and one caller
rotating a value would otherwise collect a fresh bucket per request from the built-in `rate`
middleware, the server-action rate limiter, and the action replay quota.

Behind a reverse proxy that is not on the same host — nginx or Traefik in another container, an
ingress controller, a service mesh — list its address or range, or every visitor is counted as one
client:

```ts
export default config({
  security: { trustedProxyIps: ['10.0.0.0/8'] },
})
```
