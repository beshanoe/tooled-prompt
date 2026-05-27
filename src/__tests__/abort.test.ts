import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runToolLoop } from '../executor.js';
import { parseSSEStream } from '../streaming.js';
import type { ResolvedTooledPromptConfig } from '../types.js';
import { TooledPromptEmitter } from '../events.js';

describe('user-supplied AbortSignal', () => {
  let originalFetch: typeof globalThis.fetch;
  let emitter: TooledPromptEmitter;
  let baseConfig: ResolvedTooledPromptConfig;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    emitter = new TooledPromptEmitter();
    baseConfig = {
      apiUrl: 'http://localhost:8080/v1',
      modelName: 'test-model',
      apiKey: 'test-key',
      maxIterations: undefined,
      temperature: undefined,
      stream: true,
      timeout: 60_000,
      silent: true,
      showThinking: false,
      provider: 'openai',
      maxTokens: undefined,
      systemPrompt: undefined,
      maxToolResultLength: undefined,
      streamChunkTimeoutMs: undefined,
      signal: undefined,
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('throws AbortError without making a fetch when signal is already aborted', async () => {
    const mockFetch = vi.fn();
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const ac = new AbortController();
    ac.abort();

    const config = { ...baseConfig, signal: ac.signal };
    await expect(runToolLoop('hello', [], config, emitter)).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('aborts mid-stream and cancels the reader when signal fires', async () => {
    const cancelSpy = vi.fn();
    const encoder = new TextEncoder();
    const ac = new AbortController();

    // Body that emits one chunk and then stalls until cancelled.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
        // Hang forever otherwise.
      },
      cancel() {
        cancelSpy();
      },
    });

    const mockFetch = vi.fn(
      async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const config = { ...baseConfig, signal: ac.signal };
    const runPromise = runToolLoop('hello', [], config, emitter);

    // Let the fetch resolve and the first chunk be read, then abort.
    setTimeout(() => ac.abort(), 50);

    await expect(runPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelSpy).toHaveBeenCalled();
  }, 5000);

  it('preserves the "Request timeout" error when no user signal and timeout fires', async () => {
    const encoder = new TextEncoder();
    const mockFetch = vi.fn((_url: string, options: { signal?: AbortSignal }) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
          options?.signal?.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          });
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const config = { ...baseConfig, timeout: 200 };
    await expect(runToolLoop('hello', [], config, emitter)).rejects.toThrow(/timeout/i);
  }, 5000);

  it('removes its abort listener after the stream completes, so a reused signal does not leak or reject orphaned promises', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const reader = stream.getReader();

    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');

    // Track unhandled rejections that would surface from an orphaned abortPromise.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      // Consume the whole stream to normal completion (signal never fires here).
      for await (const _ of parseSSEStream(reader, 30_000, ac.signal)) {
        /* drain */
      }

      // The listener must have been removed on completion.
      expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));

      // Aborting now must not reject any leftover promise.
      ac.abort();
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
