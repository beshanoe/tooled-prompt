/**
 * Shared streaming utilities used by provider adapters
 */

/**
 * Parse SSE stream and yield chunks.
 * Shared utility used by OpenAI and Anthropic providers.
 *
 * `chunkTimeoutMs` guards against servers that open a response body but then
 * stall — with no deadline, `reader.read()` would await forever.
 *
 * `signal` is the caller-supplied AbortSignal. When it fires we cancel the
 * reader and throw `DOMException('Aborted', 'AbortError')`, distinct from the
 * chunk-timeout error.
 */
export async function* parseSSEStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunkTimeoutMs = 30_000,
  signal?: AbortSignal,
): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let buffer = '';

  if (signal?.aborted) {
    await reader.cancel().catch(() => {});
    throw new DOMException('Aborted', 'AbortError');
  }

  // One listener for the whole stream; once it fires, the generator unwinds.
  // The listener is removed in the finally below so a reused signal doesn't
  // accumulate listeners (and reject orphaned promises) across iterations.
  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunkDeadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`SSE chunk timeout after ${chunkTimeoutMs}ms`)), chunkTimeoutMs);
        timer.unref?.();
      });

      let result: { done: boolean; value?: Uint8Array };
      try {
        const racers: Promise<{ done: boolean; value?: Uint8Array }>[] = [reader.read(), chunkDeadline];
        if (abortPromise) racers.push(abortPromise);
        result = await Promise.race(racers);
      } catch (err) {
        await reader.cancel().catch(() => {});
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }

      const { done, value } = result;
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6).trim();
          if (data === '[DONE]') return;
          try {
            yield JSON.parse(data);
          } catch {
            // Skip invalid JSON
          }
        }
      }
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
