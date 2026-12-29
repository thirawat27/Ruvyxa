import type { Adapter, AdapterArtifact, AdapterOutput, BuildContext } from '@ruvyxa/core'
import {
  CLIENT_BUNDLE_PREFIX,
  clientBuildOutput,
  documentCacheOptionsSource,
  isrTemporaryCacheSource,
  platformDocumentStoreSource,
  DEFAULT_SECURITY_HEADERS,
  IMMUTABLE_CACHE_CONTROL,
  nonPublishableStrategies,
  projectRelativeOutDir,
  PUBLIC_ASSET_CACHE_CONTROL,
  publicAssetGlobs,
  runtimeBuildPolicy,
  validateBuildContext,
} from '@ruvyxa/core'

/** Node.js runtimes Cloud Functions (2nd gen) accepts. */
export type FirebaseRuntime = 'nodejs20' | 'nodejs22' | 'nodejs24'

/** Options for Firebase Hosting and Cloud Functions deployments. */
export interface FirebaseAdapterOptions {
  /** Cloud Functions export and Hosting rewrite ID. @default "ruvyxaServer" */
  functionName?: string
  /** Cloud Functions region colocated with Firebase Hosting. @default "us-central1" */
  region?: string
  /**
   * Cloud Functions runtime. Node 24 is generally available on the
   * second-generation functions this adapter emits; the older runtimes are
   * here for a project pinned to one.
   * @default "nodejs24"
   */
  runtime?: FirebaseRuntime
  /**
   * Emit a project-root `firebase.json`. Existing configuration is never overwritten.
   * @default true
   */
  projectConfig?: boolean
}

/** Create a Firebase Hosting adapter backed by a second-generation HTTPS function. */
export function firebase(options: FirebaseAdapterOptions = {}): Adapter {
  const functionName = options.functionName ?? 'ruvyxaServer'
  const region = options.region ?? 'us-central1'
  const runtime = options.runtime ?? 'nodejs24'
  // The function package's `engines.node` has to name the same major as
  // firebase.json, or the Firebase CLI rejects the deploy over the mismatch.
  const nodeMajor = runtime.replace('nodejs', '')

  if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,62}$/.test(functionName)) {
    throw new Error(
      '[RUV2001] firebaseAdapter: "functionName" must be a valid JavaScript identifier',
    )
  }
  if (!['nodejs20', 'nodejs22', 'nodejs24'].includes(runtime)) {
    throw new Error('[RUV2001] firebaseAdapter: "runtime" must be nodejs20, nodejs22, or nodejs24')
  }
  if (!/^[a-z]+-[a-z]+\d+$/.test(region)) {
    throw new Error(
      '[RUV2001] firebaseAdapter: "region" must be a Google Cloud region such as asia-east1',
    )
  }

  return {
    name: 'firebase',
    target: 'serverless',
    supports: ['ssr', 'ssg', 'csr', 'isr', 'ppr', 'api'],
    build(ctx: BuildContext): AdapterOutput {
      validateBuildContext(ctx, 'firebaseAdapter')

      // `firebase deploy` resolves `functions.source` and `hosting.public`
      // relative to the directory holding firebase.json. The project-root copy
      // therefore has to name this build's `outDir` — hard-coding `.ruvyxa`
      // pointed a project that configures `outDir` at a directory that does not
      // exist — while the copy inside the deploy directory names its own
      // siblings, so `firebase deploy` also works from there.
      const relativeOutDir = projectRelativeOutDir(ctx)
      const firebaseConfigFor = (functionsSource: string, hostingPublic: string) =>
        JSON.stringify(
          {
            functions: [
              {
                source: functionsSource,
                codebase: 'ruvyxa',
                runtime,
              },
            ],
            hosting: {
              public: hostingPublic,
              ignore: ['firebase.json', '**/.*', '**/node_modules/**'],
              headers: [
                {
                  // The security defaults, on everything Hosting answers.
                  //
                  // A pre-rendered document and every public file are served
                  // from `public` without the rewrite ever reaching the
                  // function, and the function is where `createHandler` sets
                  // these. So a deployed SSG page carried none of them while
                  // the same page under `ruvyxa start` carried all seven.
                  source: '**',
                  headers: Object.entries(DEFAULT_SECURITY_HEADERS).map(([key, value]) => ({
                    key,
                    value,
                  })),
                },
                {
                  source: `${CLIENT_BUNDLE_PREFIX}**`,
                  headers: [{ key: 'Cache-Control', value: IMMUTABLE_CACHE_CONTROL }],
                },
                ...publicAssetGlobs().map((glob) => ({
                  source: `**${glob}`,
                  headers: [{ key: 'Cache-Control', value: PUBLIC_ASSET_CACHE_CONTROL }],
                })),
              ],
              rewrites: [
                {
                  source: '**',
                  function: {
                    functionId: functionName,
                    region,
                    pinTag: true,
                  },
                },
              ],
            },
          },
          null,
          2,
        )

      const projectFirebaseConfig = firebaseConfigFor(
        `${relativeOutDir}/deploy/firebase/functions`,
        `${relativeOutDir}/deploy/firebase/public`,
      )
      const deployFirebaseConfig = firebaseConfigFor('functions', 'public')

      const functionPackage = JSON.stringify(
        {
          name: 'ruvyxa-firebase-functions',
          private: true,
          type: 'module',
          main: 'index.mjs',
          engines: { node: nodeMajor },
          dependencies: { 'firebase-functions': '^7.3.0' },
        },
        null,
        2,
      )

      return {
        name: 'firebase',
        target: 'serverless',
        platform: 'firebase',
        runtime: 'node',
        entry: `${ctx.outDir}/server/app`,
        assetsDir: `${ctx.outDir}/assets`,
        ...clientBuildOutput(ctx),
        functionsDir: `${ctx.outDir}/deploy/firebase/functions`,
        configFiles: ['firebase.json'],
        artifacts: [
          {
            kind: 'static-site',
            path: 'deploy/firebase/public',
            optional: true,
            excludeStrategies: nonPublishableStrategies(),
          },
          {
            kind: 'function',
            path: 'deploy/firebase/functions',
            handlerSource: firebaseHandlerSource(
              functionName,
              region,
              runtimeBuildPolicy(ctx),
              ctx.deployManifest?.buildId ?? '',
            ),
          },
          {
            kind: 'file',
            path: 'deploy/firebase/functions/package.json',
            contents: functionPackage + '\n',
          },
          {
            kind: 'file',
            path: 'deploy/firebase/firebase.json',
            contents: deployFirebaseConfig + '\n',
          },
          {
            kind: 'file',
            path: 'deploy/firebase/README.md',
            contents:
              '# Ruvyxa on Firebase Hosting\n\n' +
              'Select a Firebase project, build, then deploy Hosting and Functions together:\n\n' +
              '```bash\nruvyxa build --adapter firebase\nfirebase deploy --only hosting,functions\n```\n',
          },
          ...(options.projectConfig === false
            ? []
            : [
                {
                  kind: 'file',
                  path: 'firebase.json',
                  scope: 'project',
                  skipIfExists: true,
                  contents: projectFirebaseConfig + '\n',
                } satisfies AdapterArtifact,
              ]),
        ],
      }
    },
  }
}

/**
 * `requestUrl(host, target)` for the emitted function: the request's own
 * origin plus its target, or `null` when either is not what it claims to be.
 * The vercel adapter and `standalone-server.ts` carry the same rule; the three
 * are held by a `//attacker.example` request in each suite.
 */
const REQUEST_URL_SOURCE = String.raw`const AUTHORITY = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

function requestUrl(host, target) {
  const authority = host || 'localhost';
  const path = String(target ?? '/');
  if (!AUTHORITY.test(authority) || !path.startsWith('/')) return null;
  // A run of leading slashes collapses to one, so the target is always a path
  // on this origin.
  return new URL('https://' + authority + path.replace(/^\/+/, '/'));
}`

/** Firebase Functions v2 wrapper around the shared Ruvyxa serverless handler. */
function firebaseHandlerSource(
  functionName: string,
  region: string,
  runtimePolicy: unknown,
  buildId: string,
): string {
  return `import { onRequest } from 'firebase-functions/v2/https';
import { createHandler, prerenderRelativePath } from './serverless-handler.mjs';
import { projectProxy, documentCacheHandler, loadActionModule, loadRouteModule } from './route-modules.mjs';
import manifest from './manifest.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const runtimePolicy = ${JSON.stringify(runtimePolicy ?? {})};

const prerenderDir = path.join(import.meta.dirname, 'prerender');
${isrTemporaryCacheSource(buildId)}

${platformDocumentStoreSource()}

const handler = createHandler({
  routes: manifest.routes,
  middleware: runtimePolicy.middleware,
  headers: runtimePolicy.headers,
  redirects: runtimePolicy.redirects,
  rewrites: runtimePolicy.rewrites,
  i18n: manifest.i18n,
  importPage: loadRouteModule,
  importApi: loadRouteModule,
  importAction: loadActionModule,
  proxy: projectProxy,
  security: runtimePolicy.security,
${documentCacheOptionsSource('platformReadPrerendered', 'platformWritePrerendered')}
  // The project's own not-found page, pre-rendered by the build and carried
  // inline in the manifest: an unmatched URL is answered with the page the
  // application actually wrote, on every host.
  notFoundDocument: manifest.notFoundDocument,
  supportedStrategies: ['ssr', 'ssg', 'csr', 'isr', 'ppr', 'api'],
});

${REQUEST_URL_SOURCE}

async function requestBody(req) {
  if (req.rawBody) return req.rawBody;
  if (req.body === undefined || req.body === null) return undefined;
  if (typeof req.body === 'string' || ArrayBuffer.isView(req.body)) return req.body;
  const contentType = String(req.headers['content-type'] ?? '');
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return new URLSearchParams(req.body).toString();
  }
  return JSON.stringify(req.body);
}

export const ${functionName} = onRequest(
  { region: ${JSON.stringify(region)}, timeoutSeconds: 60 },
  async (req, res) => {
    // Origin plus target, never \`new URL(target, base)\`: a target that begins
    // with \`//\` is scheme-relative to the WHATWG parser, so
    // \`GET //attacker.example/x\` became a \`request.url\` on \`attacker.example\`.
    //
    // Hosting calls this function under the function's own host name and puts
    // the visitor's in \`X-Forwarded-Host\`. The browser's \`Origin\` names the
    // latter, so comparing it with \`Host\` refused every action as cross-site.
    // A page on another site cannot set this header without a CORS preflight.
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const url = requestUrl(host, req.originalUrl ?? req.url);
    if (!url) {
      res.status(400);
      res.end('Bad Request');
      return;
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }
    if (host) headers.set('host', host);
    const requestInit = { method: req.method, headers };
    if (req.method !== 'GET' && req.method !== 'HEAD') requestInit.body = await requestBody(req);
    const response = await handler(new Request(url.toString(), requestInit));
    res.status(response.status);
    for (const [key, value] of response.headers.entries()) {
      if (key !== 'set-cookie') res.setHeader(key, value);
    }
    const cookies = response.headers.getSetCookie?.() ?? [];
    if (cookies.length > 0) res.setHeader('set-cookie', cookies);
    if (!response.body) {
      res.end();
      return;
    }
    // Piped rather than collected into one buffer, matching the standalone
    // server and the Vercel function: a second-generation function runs on
    // Cloud Run, which forwards bytes as they are written, so buffering only
    // added the whole response to this instance's memory and pushed the first
    // byte back to the last.
    await pipeline(Readable.fromWeb(response.body), res);
  },
);
`
}

export default firebase
