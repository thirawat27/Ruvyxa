import type { Schema } from './server.js'

/**
 * Run an action's schema, marking what it throws as a refusal of the input.
 *
 * `runtime/action-runtime.mjs` lives in another bundle, so the mark is a
 * registered symbol: with it a bad field is answered `400`, without it the same
 * throw is indistinguishable from the action itself failing. The error is
 * otherwise the schema's own, for a test that calls the action directly.
 */
export function parseActionInput<TInput>(schema: Schema<TInput>, rawInput: unknown): TInput {
  try {
    return schema.parse(rawInput)
  } catch (error) {
    if (error instanceof Error && Object.isExtensible(error)) {
      Object.defineProperty(error, Symbol.for('ruvyxa.actionInputError'), { value: true })
    }
    throw error
  }
}
