import type { StandaloneServerOptions } from './standalone-server.js'

/**
 * The parts of the standalone server that resize images on request.
 *
 * Empty unless the project turned `image.onDemand` on, so a deployment that
 * does not use it neither carries the codec nor starts a worker.
 */
export function onDemandImageSource(options: StandaloneServerOptions): {
  imports: string
  setup: string
  handlerOptions: string
} {
  const image = options.runtimePolicy?.image as
    { onDemand?: boolean; maxWidth?: number } | undefined
  if (image?.onDemand !== true || options.publicFiles === false) {
    return { imports: '', setup: '', handlerOptions: '' }
  }
  return {
    imports: "import { createImageOptimizer } from './image-optimizer.mjs';\n",
    setup: `const optimizeImage = createImageOptimizer({
  findSource: (pathname) => resolveStaticFile(pathname, true),
  maxWidth: runtimePolicy.image.maxWidth,
  report: (message, fields) => log('error', message, fields),
});

`,
    handlerOptions: `  optimizeImage,
  imageQuality: runtimePolicy.image.quality,
`,
  }
}
