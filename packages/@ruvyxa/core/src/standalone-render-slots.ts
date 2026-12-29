/**
 * The part of the standalone server that bounds how many renders run at once.
 *
 * A slot is taken when a request reaches for its route's module, which every
 * render and every API handler has to do first, and nothing else does. A
 * request answered from a stored document, a published file, or a rule never
 * asks for one, so a burst of readers on a cached page is not refused for
 * renders that nobody needs.
 */
export function renderSlotSource(): string {
  return `const renderSlots = new AsyncLocalStorage();

/** Thrown to a request that needs a render when there is no room for one. */
class RenderRefusedError extends Error {
  name = 'RenderRefusedError';
}

/** One request's claim on a render slot: taken at most once, always given back. */
class RenderSlot {
  refused = false;
  #taken = null;
  #held = false;
  #finished = false;

  take() {
    this.#taken ??= this.#acquire();
    return this.#taken;
  }

  async #acquire() {
    if (!(await admission.acquire())) {
      this.refused = true;
      throw new RenderRefusedError('no render slot');
    }
    // The request may have timed out while it waited.
    if (this.#finished) admission.release();
    else this.#held = true;
  }

  finish() {
    this.#finished = true;
    if (this.#held) admission.release();
    this.#held = false;
  }
}

/** A route's module, once there is room to run it. */
async function loadAdmittedModule(routeId, { background = false } = {}) {
  // A refresh behind a response is one per path already, and the request it
  // started from has its answer.
  if (!background) await renderSlots.getStore()?.take();
  return loadRouteModule(routeId);
}

/**
 * Build the request and run the handler, holding a render slot for as long as
 * it needs one.
 *
 * The Node transport reads a request body *before* calling this, under its own
 * deadlines and its own cap on concurrent reads (\`MAX_BODY_READS\`). Reading it
 * with a slot in hand bounded the buffers, but let a client trickling its
 * upload hold a render slot with no deadline at all.
 *
 * The slot is given back when the **response** exists, not when its body has
 * finished — the same boundary the render deadline uses, and for a sharper
 * reason here: a server-sent-event stream holds its body open for hours, and a
 * slot held that long would take the pool down to nothing after a handful of
 * subscribers. What is being bounded is the render, which is the part that
 * competes for the CPU.
 *
 * A request that is not a read always runs project code, so it takes its slot
 * first and is refused before anything is built for it.
 *
 * \`abandon\` is what the request's \`signal\` follows: the deadline aborts it, and
 * so does a client that leaves.
 */
async function handleAdmitted(buildRequest, pathname, isRead, files, abandon) {
  if (!admission) return handleWithTimeout(await buildRequest(), files, abandon);
  const slot = new RenderSlot();
  try {
    if (!isRead) await slot.take();
    const request = await buildRequest();
    const response = await renderSlots.run(slot, () => handleWithTimeout(request, files, abandon));
    // Endpoints that answer their own render errors turned the refusal into one.
    if (!slot.refused) return response;
  } catch (error) {
    if (!slot.refused) throw error;
  } finally {
    slot.finish();
  }
  // Either the queue is full or the server is draining. Both mean the same
  // thing to the caller, and \`Retry-After\` is true of both.
  return overloaded(
    \`refused \${pathname}: \${MAX_CONCURRENT_RENDERS} renders running and \${MAX_QUEUED_RENDERS} waiting\`,
  );
}
`
}
