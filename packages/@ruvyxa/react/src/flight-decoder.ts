/**
 * The browser half of the Flight wire format.
 *
 * `packages/ruvyxa/runtime/flight.mjs` writes every payload this reads, and
 * `tests/fixtures/flight-conformance.json` is replayed against both.
 */

import type { FlightValue } from '@ruvyxa/core/server'

const FLIGHT_PROTOCOL = 'ruvyxa.flight'
const FLIGHT_PROTOCOL_VERSION = 1
/** The largest payload the router reads, in bytes. */
export const FLIGHT_BYTE_LIMIT = 1024 * 1024
/**
 * The value and nesting ceilings this decoder enforces.
 *
 * Named rather than written into `assertFlightValue`, because they are the
 * same two numbers `MAX_NODES` and `MAX_DEPTH` name in
 * `packages/ruvyxa/runtime/flight.mjs` — the module that *writes* every
 * payload this reads. Two spellings of one bound is why
 * `tests/fixtures/flight-conformance.json` exists: the encoder producing what
 * this refuses is not an error anybody sees, only a soft navigation that
 * silently becomes a full page load.
 */
const FLIGHT_MAX_NODES = 10_000
/** The nesting ceiling beside {@link FLIGHT_MAX_NODES}. */
const FLIGHT_MAX_DEPTH = 64

/** Read one Flight payload, or throw. Not re-exported from the package index. */
export function decodeFlight(
  payload: string,
  artifactVersion: string,
  pathname: string,
): FlightValue {
  const envelope: unknown = JSON.parse(payload)
  if (!isRecord(envelope)) throw new Error('Flight payload must be an object')
  if (
    envelope.protocol !== FLIGHT_PROTOCOL ||
    envelope.protocolVersion !== FLIGHT_PROTOCOL_VERSION ||
    envelope.manifestVersion !== artifactVersion ||
    envelope.route !== pathname
  ) {
    throw new Error('Flight payload does not match the requested route artifact')
  }
  assertFlightValue(envelope.tree, 0, { count: 0 })
  return envelope.tree as FlightValue
}

function assertFlightValue(value: unknown, depth: number, state: { count: number }): void {
  state.count += 1
  if (state.count > FLIGHT_MAX_NODES || depth > FLIGHT_MAX_DEPTH) {
    throw new Error('Flight payload exceeds its value limit')
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return
  }
  if (Array.isArray(value)) {
    for (const child of value) assertFlightValue(child, depth + 1, state)
    return
  }
  if (!isRecord(value)) throw new Error('Flight payload contains an unsupported value')
  for (const [key, child] of Object.entries(value)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
      throw new Error('Flight payload contains an unsafe object key')
    }
    assertFlightValue(child, depth + 1, state)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
