/**
 * Factory for creating tooled-prompt instances
 *
 * Supports configuration priority (highest to lowest):
 * 1. Per-call config (passed to executor)
 * 2. Instance config (factory initial, mutated by setConfig)
 * 3. Hardcoded defaults
 */

import type { ZodType } from 'zod';
import {
  TOOL_SYMBOL,
  type ToolFunction,
  type TooledPromptConfig,
  type ResolvedTooledPromptConfig,
  type TooledPromptInstance,
  type PromptExecutor,
  type PromptResult,
  type PromptTaggedTemplate,
  type SimpleSchema,
  type ResolvedSchema,
  type ContentPart,
  type PromptContent,
  type ProcessedSystemPrompt,
  type PromptUsage,
  type Usage,
  isZodSchema,
  isSimpleSchema,
  resolveSchema,
} from './types.js';
import { tool } from './tool.js';
import { buildPromptText, runToolLoop } from './executor.js';
import { processImageValues } from './image.js';
import { TooledPromptEmitter, installDefaultHandlers, type TooledPromptEvents } from './events.js';
import { RETURN_SYMBOL, RETURN_SENTINEL, createStore } from './store.js';
import { MESSAGES_SYMBOL, createMessagesSentinel, type MessagesSentinel } from './messages.js';
import { getProvider } from './providers/index.js';

/**
 * Default configuration values
 */
const DEFAULTS: ResolvedTooledPromptConfig = {
  apiUrl: '',
  modelName: '',
  apiKey: undefined,
  maxIterations: undefined,
  temperature: undefined,
  stream: true,
  timeout: 60000,
  silent: false,
  showThinking: false,
  provider: 'openai',
  maxTokens: undefined,
  systemPrompt: undefined,
  maxToolResultLength: undefined,
  streamChunkTimeoutMs: undefined,
  signal: undefined,
};

/**
 * Validate configuration values
 * @throws Error if config values are invalid
 */
function validateConfig(config: TooledPromptConfig): void {
  if (config.temperature !== undefined && (config.temperature < 0 || config.temperature > 2)) {
    throw new Error('temperature must be between 0 and 2');
  }
  if (config.maxIterations !== undefined && (config.maxIterations < 1 || !Number.isInteger(config.maxIterations))) {
    throw new Error('maxIterations must be a positive integer');
  }
  if (config.timeout !== undefined && (config.timeout < 0 || !Number.isFinite(config.timeout))) {
    throw new Error('timeout must be a positive number');
  }
  if (config.maxTokens !== undefined && (config.maxTokens < 1 || !Number.isInteger(config.maxTokens))) {
    throw new Error('maxTokens must be a positive integer');
  }
  if (
    config.streamChunkTimeoutMs !== undefined &&
    (config.streamChunkTimeoutMs <= 0 || !Number.isFinite(config.streamChunkTimeoutMs))
  ) {
    throw new Error('streamChunkTimeoutMs must be a positive number');
  }
}

/**
 * Merge multiple configs, with earlier configs taking priority
 * undefined values are skipped, allowing lower-priority configs to provide defaults
 */
function mergeConfigs(...configs: TooledPromptConfig[]): ResolvedTooledPromptConfig {
  const result: Record<string, unknown> = {};

  // Process configs in order (first has highest priority)
  for (const config of configs) {
    for (const [key, value] of Object.entries(config)) {
      if (value !== undefined && result[key] === undefined) {
        result[key] = value;
      }
    }
  }

  // Apply defaults for any remaining undefined values
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (result[key] === undefined) {
      result[key] = value;
    }
  }

  return result as unknown as ResolvedTooledPromptConfig;
}

/**
 * Create a tooled-prompt instance with its own configuration
 *
 * @param config - Initial configuration (optional)
 * @returns A tooled-prompt instance with prompt, tool, setConfig, on, and off
 *
 * @example
 * ```typescript
 * // Create with defaults (silent)
 * const { prompt, tool, setConfig, on } = createTooledPrompt();
 *
 * // Create with custom config
 * const anthropic = createTooledPrompt({
 *   apiUrl: 'https://api.anthropic.com/v1',
 *   apiKey: process.env.ANTHROPIC_API_KEY,
 * });
 *
 * // Multiple isolated instances
 * const openai = createTooledPrompt({ apiUrl: 'https://api.openai.com/v1' });
 * const local = createTooledPrompt({ apiUrl: 'http://localhost:8080/v1' });
 * ```
 */
export function createTooledPrompt(initialConfig: TooledPromptConfig = {}): TooledPromptInstance {
  // Validate initial config
  validateConfig(initialConfig);

  // Single mutable config (copy so we don't mutate the caller's object)
  let config: TooledPromptConfig = { ...initialConfig };

  // Event emitter for this instance
  const emitter = new TooledPromptEmitter();

  // Per-call config stash so default handlers can see it during execution
  let activePerCallConfig: TooledPromptConfig = {};

  // Auto-install default logging handlers (gated by config)
  installDefaultHandlers(emitter, {
    isSilent: () => resolveConfig(activePerCallConfig).silent,
    showThinking: () => resolveConfig(activePerCallConfig).showThinking,
  });

  /**
   * Resolve the current config by merging all sources
   */
  function resolveConfig(perCallConfig: TooledPromptConfig = {}): ResolvedTooledPromptConfig {
    return mergeConfigs(
      perCallConfig, // 1. Per-call (highest priority)
      config, // 2. Instance config (factory initial, mutated by setConfig)
      DEFAULTS, // 3. Hardcoded defaults (applied in mergeConfigs)
    );
  }

  /**
   * Update the instance configuration
   */
  function setConfig(newConfig: TooledPromptConfig): void {
    validateConfig(newConfig);
    config = { ...config, ...newConfig };
  }

  /**
   * Tagged template for system prompts — extracts tools, images, and text
   */
  function systemPromptTag(strings: TemplateStringsArray, ...values: unknown[]): ProcessedSystemPrompt {
    const spTools: ToolFunction[] = [];
    const spImages: ContentPart[] = [];

    // Extract tools and auto-wrap functions (same logic as prompt())
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (typeof value === 'function') {
        if (TOOL_SYMBOL in value) {
          spTools.push(value as ToolFunction);
        } else {
          const wrapped = tool(value as (...args: any[]) => any);
          spTools.push(wrapped as ToolFunction);
          values[i] = wrapped;
        }
      }
    }

    // Build prompt text (handles tool refs → "the X tool" and images)
    const content = buildPromptText(strings, values);

    // Separate images from content
    if (Array.isArray(content)) {
      const textParts: ContentPart[] = [];
      for (const part of content) {
        if (part.type === 'image_url') {
          spImages.push(part);
        } else {
          textParts.push(part);
        }
      }
      // Return text-only content (images go separately)
      const textContent = textParts.length === 1 && textParts[0].type === 'text' ? textParts[0].text : textParts;
      return { content: textContent as PromptContent, tools: spTools, images: spImages };
    }

    return { content, tools: spTools, images: spImages };
  }

  /**
   * Resolve system prompt config into components
   */
  function resolveSystemPrompt(config: ResolvedTooledPromptConfig): {
    systemContent?: PromptContent;
    systemTools: ToolFunction[];
    systemImages: ContentPart[];
  } {
    const sp = config.systemPrompt;
    if (sp === undefined) {
      return { systemTools: [], systemImages: [] };
    }
    if (typeof sp === 'string') {
      return { systemContent: sp, systemTools: [], systemImages: [] };
    }
    // Builder callback
    const processed = sp(systemPromptTag);
    return {
      systemContent: processed.content,
      systemTools: processed.tools,
      systemImages: processed.images,
    };
  }

  /**
   * Collect config-level tools (per-call + instance concatenated)
   */
  function collectConfigTools(perCallConfig: TooledPromptConfig = {}): ToolFunction[] {
    return [...(perCallConfig.tools || []), ...(config.tools || [])];
  }

  /**
   * Extract tools and return sentinel indices from template values.
   * Auto-wraps plain functions as tools.
   */
  function extractTemplateTools(
    strings: TemplateStringsArray,
    values: unknown[],
  ): { tools: ToolFunction[]; returnIndices: number[]; messagesIndex: number | undefined } {
    const tools: ToolFunction[] = [];
    const returnIndices: number[] = [];
    let messagesIndex: number | undefined;

    for (let i = 0; i < values.length; i++) {
      const value = values[i];

      // Detect return sentinel
      if (typeof value === 'object' && value !== null && RETURN_SYMBOL in value) {
        returnIndices.push(i);
        continue;
      }

      // Detect messages sentinel
      if (typeof value === 'object' && value !== null && MESSAGES_SYMBOL in value) {
        if (messagesIndex !== undefined) {
          throw new Error('Only one prompt.messages() is allowed per template');
        }
        messagesIndex = i;
        continue;
      }

      if (typeof value === 'function') {
        // If already a tool, use as-is; otherwise auto-wrap
        if (TOOL_SYMBOL in value) {
          tools.push(value as ToolFunction);
        } else {
          const fn = value as (...args: any[]) => any;
          // Check if anonymous (no name)
          if (!fn.name) {
            // Build context from template strings
            const before = strings[i].slice(-20).trim();
            const after = strings[i + 1]?.slice(0, 20).trim() || '';
            const wrapped = tool(fn);
            const assignedName = (wrapped as ToolFunction)[TOOL_SYMBOL].name;

            console.warn(
              `⚠️  Anonymous function detected (assigned name: ${assignedName})\n` +
                `    Location: ...${before} \${} ${after}...\n` +
                `    Tip: Use tool({ myFunc }) to provide a name`,
            );
            tools.push(wrapped as ToolFunction);
          } else {
            // Auto-wrap plain function as tool
            const wrapped = tool(fn);
            tools.push(wrapped as ToolFunction);
          }
        }
      }
    }

    return { tools, returnIndices, messagesIndex };
  }

  /**
   * Deduplicate tools by name — later tools override earlier ones.
   */
  function deduplicateTools(previous: ToolFunction[], incoming: ToolFunction[]): ToolFunction[] {
    const byName = new Map<string, ToolFunction>();
    for (const t of previous) byName.set(t[TOOL_SYMBOL].name, t);
    for (const t of incoming) byName.set(t[TOOL_SYMBOL].name, t);
    return Array.from(byName.values());
  }

  /**
   * Shared executor logic used by both `prompt()` and `buildNext()`.
   *
   * The caller supplies the differing parts:
   * - `tools`: pre-assembled tool list (before config tools are added)
   * - `includeSystemPrompt`: whether to resolve + send the system prompt (first call only)
   * - `history`: previous messages for continuations, undefined for first call
   */
  interface ExecuteParams {
    strings: TemplateStringsArray;
    values: unknown[];
    tools: ToolFunction[];
    returnIndices: number[];
    messagesIndex: number | undefined;
    includeSystemPrompt?: boolean;
    history?: unknown[];
    prevCumulativeUsage?: Usage;
  }

  function makeExecutor(params: ExecuteParams): PromptExecutor {
    const execute = async <T = string>(
      schemaOrConfig?: ZodType<T> | SimpleSchema | TooledPromptConfig,
      maybeConfig?: TooledPromptConfig,
    ): Promise<PromptResult<T>> => {
      let resolved: ResolvedSchema<T> | undefined;
      let perCallConfig: TooledPromptConfig;

      if (isZodSchema(schemaOrConfig)) {
        resolved = resolveSchema<T>(schemaOrConfig);
        perCallConfig = maybeConfig || {};
      } else if (isSimpleSchema(schemaOrConfig)) {
        resolved = resolveSchema<T>(schemaOrConfig);
        perCallConfig = maybeConfig || {};
      } else {
        resolved = undefined;
        perCallConfig = (schemaOrConfig as TooledPromptConfig) || {};
      }

      const resolvedConfig = resolveConfig(perCallConfig);
      const configTools = collectConfigTools(perCallConfig);

      // Expose per-call config to default handlers (silent, showThinking)
      activePerCallConfig = perCallConfig;

      try {
        // Resolve system prompt (only on first call, not continuations)
        let systemContent: PromptContent | undefined;
        let systemImages: ContentPart[] | undefined;
        let systemTools: ToolFunction[] = [];
        if (params.includeSystemPrompt) {
          const sp = resolveSystemPrompt(resolvedConfig);
          systemContent = sp.systemContent;
          systemImages = sp.systemImages.length > 0 ? sp.systemImages : undefined;
          systemTools = sp.systemTools;
        }

        // Deduplicate tools by name across all sources. On `next` calls,
        // system/config tools are already in params.tools (carried forward via
        // prevTools/allTools), so re-appending them would send duplicate tool
        // schemas to the LLM, wasting tokens on every subsequent request.
        const baseTools: ToolFunction[] = [];
        {
          const seenNames = new Set<string>();
          for (const t of [...params.tools, ...systemTools, ...configTools]) {
            const name = t[TOOL_SYMBOL].name;
            if (!seenNames.has(name)) {
              seenNames.add(name);
              baseTools.push(t);
            }
          }
        }

        // Handle messages sentinel
        let messagesHistory: unknown[] | undefined;
        if (params.messagesIndex !== undefined) {
          const sentinel = params.values[params.messagesIndex] as MessagesSentinel;
          const provider = getProvider(resolvedConfig.provider);
          messagesHistory = sentinel.messages.map((msg) =>
            msg.role === 'user'
              ? provider.formatUserMessage(msg.content)
              : provider.formatAssistantMessage(msg.content, []),
          );
          // Replace sentinel in values with empty string so it doesn't appear in prompt text
          params.values = [...params.values];
          params.values[params.messagesIndex] = '';
        }

        // Also strip return sentinels from values
        if (params.returnIndices.length > 0) {
          if (!messagesHistory) {
            // Only copy if we haven't already copied above
            params.values = [...params.values];
          }
        }

        // Handle return sentinels
        if (params.returnIndices.length > 0) {
          if (!resolved) {
            throw new Error('prompt.return requires a schema — pass a Zod schema or SimpleSchema to the executor');
          }

          const resolvedValues = [...params.values];
          const returnStore = createStore<T>('return_value', resolved);

          for (const i of params.returnIndices) {
            resolvedValues[i] = returnStore;
          }

          const allTools = [...baseTools, returnStore as unknown as ToolFunction];
          const processed = await processImageValues(resolvedValues);
          const promptText = buildPromptText(params.strings, processed);
          const historyToUse = messagesHistory || params.history;
          const {
            result,
            messages: providerMessages,
            usage: callUsage,
          } = await runToolLoop<T>(
            promptText,
            allTools,
            resolvedConfig,
            emitter,
            undefined,
            returnStore,
            systemContent,
            systemImages,
            historyToUse,
          );
          const promptUsage = buildPromptUsage(callUsage, params.prevCumulativeUsage);
          return {
            data: result,
            usage: promptUsage,
            next: buildNext(providerMessages, allTools, promptUsage?.cumulative),
          };
        }

        const allTools = [...baseTools];
        const processedValues = await processImageValues(params.values);
        const promptText = buildPromptText(params.strings, processedValues);
        const historyToUse = messagesHistory || params.history;
        const {
          result,
          messages: providerMessages,
          usage: callUsage,
        } = await runToolLoop(
          promptText,
          allTools,
          resolvedConfig,
          emitter,
          resolved,
          undefined,
          systemContent,
          systemImages,
          historyToUse,
        );
        const promptUsage = buildPromptUsage(callUsage, params.prevCumulativeUsage);
        return {
          data: result,
          usage: promptUsage,
          next: buildNext(providerMessages, allTools, promptUsage?.cumulative),
        };
      } finally {
        activePerCallConfig = {};
      }
    };

    return execute as PromptExecutor;
  }

  function buildPromptUsage(callUsage: Usage | undefined, prevCumulative: Usage | undefined): PromptUsage | undefined {
    if (!callUsage) return undefined;
    return {
      call: callUsage,
      cumulative: prevCumulative
        ? {
            promptTokens: prevCumulative.promptTokens + callUsage.promptTokens,
            completionTokens: prevCumulative.completionTokens + callUsage.completionTokens,
            totalTokens: prevCumulative.totalTokens + callUsage.totalTokens,
          }
        : { ...callUsage },
    };
  }

  /**
   * Build a `next` tagged template from conversation history and previous tools.
   */
  function buildNext(
    prevProviderMessages: unknown[],
    prevTools: ToolFunction[],
    prevCumulativeUsage?: Usage,
  ): PromptTaggedTemplate {
    function next(strings: TemplateStringsArray, ...values: unknown[]): PromptExecutor {
      const { tools: newTools, returnIndices, messagesIndex } = extractTemplateTools(strings, values);
      const mergedTools = deduplicateTools(prevTools, newTools);

      return makeExecutor({
        strings,
        values,
        tools: mergedTools,
        returnIndices,
        messagesIndex,
        history: prevProviderMessages,
        includeSystemPrompt: true,
        prevCumulativeUsage,
      });
    }

    (next as any).return = RETURN_SENTINEL;
    (next as any).messages = () => {
      throw new Error('prompt.messages() cannot be used inside next (conversation already has history)');
    };
    return next as PromptTaggedTemplate;
  }

  /**
   * Tagged template for defining LLM prompts
   */
  function prompt(strings: TemplateStringsArray, ...values: unknown[]): PromptExecutor {
    const { tools, returnIndices, messagesIndex } = extractTemplateTools(strings, values);

    return makeExecutor({
      strings,
      values,
      tools,
      returnIndices,
      messagesIndex,
      includeSystemPrompt: true,
    });
  }

  // Attach return sentinel and messages factory to prompt
  (prompt as any).return = RETURN_SENTINEL;
  (prompt as any).messages = createMessagesSentinel;

  /**
   * Subscribe to an event
   */
  function on<K extends keyof TooledPromptEvents>(event: K, handler: TooledPromptEvents[K]): void {
    emitter.on(event, handler);
  }

  /**
   * Unsubscribe from an event
   */
  function off<K extends keyof TooledPromptEvents>(event: K, handler: TooledPromptEvents[K]): void {
    emitter.off(event, handler);
  }

  return {
    prompt: prompt as TooledPromptInstance['prompt'],
    tool,
    setConfig,
    on,
    off,
  };
}
