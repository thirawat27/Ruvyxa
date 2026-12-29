import { Link } from '@ruvyxa/react'

export default function PostNotFound() {
  return (
    <section aria-labelledby="missing-title">
      <h1 id="missing-title">Post not found</h1>
      <p>No post matches that address.</p>
      <Link href="/blog">Back to all posts</Link>
    </section>
  )
}
