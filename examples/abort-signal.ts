/**
 * User-initiated cancellation via AbortSignal.
 *
 * Kicks off a long streaming response, then aborts mid-stream after
 * ABORT_AFTER_MS. The call should reject with `name: 'AbortError'`
 * (a DOMException) — distinct from the timeout-driven `Error('Request
 * timeout after Xms')`. Output stops promptly and the underlying body
 * stream is cancelled.
 *
 * Usage:
 *   tsx examples/abort-signal.ts
 *   ABORT_AFTER_MS=500 tsx examples/abort-signal.ts
 */

import './env.js';
import { prompt } from '../src/index.js';

const ABORT_AFTER_MS = Number(process.env.ABORT_AFTER_MS ?? 1500);

const t0 = Date.now();
const elapsed = () => Date.now() - t0;

const ac = new AbortController();
setTimeout(() => {
  console.error(`\n[tp-debug] firing abort at wall=${elapsed()}ms`);
  ac.abort();
}, ABORT_AFTER_MS);

try {
  const { data } = await prompt`
    Enumerate every prime number under 10000, one at a time.
    For EACH prime, show a short reasoning step explaining why the number is
    prime. Do not summarize or skip. Continue until you have covered every
    prime up to 10000.
  `({ signal: ac.signal });
  console.error(`\n[tp-debug] status=resolved wall=${elapsed()}ms data-length=${String(data ?? '').length}`);
  // If we got here, abort never took effect — that's a failure for this demo.
  process.exitCode = 1;
} catch (err) {
  const e = err as Error;
  console.error(`\n[tp-debug] status=rejected wall=${elapsed()}ms name=${e.name} message=${e.message}`);
  if (e.name !== 'AbortError') {
    console.error('[tp-debug] expected AbortError, got something else — failing');
    process.exitCode = 1;
  }
}
