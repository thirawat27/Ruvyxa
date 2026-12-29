/**
 * The npm tag a version is published under.
 *
 * npm gives a version `latest` unless it is told otherwise, and `latest` is what
 * `npm install ruvyxa` and `npm create ruvyxa` fetch. A prerelease goes under
 * `next`, so only a project that asks for it gets it.
 */
export function distTag(version) {
  return version.includes('-') ? 'next' : 'latest'
}
