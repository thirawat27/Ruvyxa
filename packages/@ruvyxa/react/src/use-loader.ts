'use client'

// State and effects over a loader's lifecycle: the react-server build
// has neither.

import { useCallback, useEffect, useInsertionEffect, useRef, useState } from 'react'

/**
 * Options for the useRuvyxaLoader hook.
 */
export interface UseLoaderOptions {
  /** If false, the loader will not execute automatically. Default: true. */
  enabled?: boolean
  /** Dependencies that trigger a refetch when changed. */
  deps?: unknown[]
}

/**
 * Result returned by the useRuvyxaLoader hook.
 */
export interface UseLoaderResult<T> {
  /** The loaded data, or undefined if still loading or errored. */
  data: T | undefined
  /** Whether the loader is currently fetching. */
  loading: boolean
  /** Error thrown by the loader, if any. */
  error: Error | undefined
  /** Manually trigger a refetch. */
  refetch: () => void
}

/**
 * React hook for consuming Ruvyxa loaders on the client side.
 *
 * Provides loading, error, and data states with automatic refetch support.
 * Handles race conditions from stale closures and component unmounting.
 *
 * Usage:
 * ```tsx
 * function UserProfile({ userId }: { userId: string }) {
 *   const { data, loading, error, refetch } = useRuvyxaLoader(
 *     () => fetch(`/api/users/${userId}`).then(r => r.json()),
 *     { deps: [userId] }
 *   )
 *
 *   if (loading) return <p>Loading...</p>
 *   if (error) return <p>Error: {error.message}</p>
 *   return <div>{data.name} <button onClick={refetch}>Refresh</button></div>
 * }
 * ```
 */
export function useRuvyxaLoader<T>(
  loader: () => Promise<T>,
  options: UseLoaderOptions = {},
): UseLoaderResult<T> {
  const { enabled = true, deps = [] } = options

  const [data, setData] = useState<T | undefined>(undefined)
  const [pending, setPending] = useState(enabled)
  const [error, setError] = useState<Error | undefined>(undefined)

  // Inline loaders are the documented API. Keep their latest implementation
  // without treating each render as a request invalidation; `deps` owns
  // automatic refetching. Written in an insertion effect, not during render,
  // so a render React discards cannot leave its loader behind; insertion
  // effects run before the effect below starts a request in the same commit.
  const loaderRef = useRef(loader)
  useInsertionEffect(() => {
    loaderRef.current = loader
  })

  // The id of the newest request; a settling request applies its result only
  // while it is still the newest one and the hook is still mounted.
  const requestIdRef = useRef(0)
  const mountedRef = useRef(false)

  // What a request is *for*: the dependency list and whether loading is on.
  // `deps` is caller-supplied, so its length can change between renders — a
  // list built from state is the obvious case — and spreading it into an
  // effect's dependency array would make that array change size, which React
  // rejects outright. Instead the list is compared here, entry by entry with
  // `Object.is` as React itself would, and a change replaces `trigger` with a
  // new object. The effect depends on that one object, so its array keeps a
  // fixed shape. Updating state while rendering is React's documented way to
  // adjust state from changed inputs, and it lets `loading` turn on in the
  // same render that changed the inputs rather than one render later.
  const [trigger, setTrigger] = useState(() => ({ deps, enabled }))
  if (trigger.enabled !== enabled || !sameEntries(trigger.deps, deps)) {
    setTrigger({ deps, enabled })
    if (enabled) {
      setPending(true)
      setError(undefined)
    }
  }

  const start = useCallback(() => {
    const id = ++requestIdRef.current
    const current = () => mountedRef.current && id === requestIdRef.current
    // Start through a resolved promise so a loader that throws before
    // returning its promise follows the same error-state path as an async
    // rejection.
    Promise.resolve()
      .then(() => loaderRef.current())
      .then(
        (result) => {
          if (!current()) return
          setData(result)
          setPending(false)
        },
        (err: unknown) => {
          if (!current()) return
          setError(err instanceof Error ? err : new Error(String(err)))
          setPending(false)
        },
      )
  }, [])

  useEffect(() => {
    mountedRef.current = true
    if (trigger.enabled) {
      start()
    } else {
      // Disabling the hook retires an in-flight request, so its completion
      // cannot update state after the caller turned loading off.
      requestIdRef.current++
    }
    return () => {
      mountedRef.current = false
    }
  }, [trigger, start])

  const refetch = useCallback(() => {
    if (!enabled) {
      requestIdRef.current++
      setPending(false)
      return
    }
    setPending(true)
    setError(undefined)
    start()
  }, [enabled, start])

  // A disabled hook is never loading, whatever the last request left behind.
  return { data, loading: enabled && pending, error, refetch }
}

/** Whether two dependency lists are equal entry by entry, as React compares them. */
function sameEntries(previous: readonly unknown[], next: readonly unknown[]): boolean {
  return (
    previous.length === next.length &&
    previous.every((value, index) => Object.is(value, next[index]))
  )
}
