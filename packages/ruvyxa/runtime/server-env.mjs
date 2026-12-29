/**
 * Loads the working directory's `.env` files as a side effect of being imported.
 *
 * A standalone server imports this first, because application modules read
 * `process.env` while they are being evaluated.
 */

import process from 'node:process'

import { loadEnvFiles } from './env-file.mjs'

loadEnvFiles(process.cwd(), process.env)
process.env.NODE_ENV ??= 'production'
