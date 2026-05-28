/**
 * Anthropic provider adapter
 *
 * Handles Anthropic Messages API format for request building,
 * response parsing, and message formatting.
 */

import type { ContentPart, PromptContent } from '../types.js';
import type { TooledPromptEmitter } from '../events.js';
import type {
  ProviderAdapter,
  ToolCallInfo,
  ToolResultInfo,
  ParsedResponse,
  Usage,
  BuildRequestParams,
  BuildRequestResult,
} from './types.js';
import { parseDataUrl, enforceAdditionalProperties } from './utils.js';
import { parseSSEStream } from '../streaming.js';

const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096;

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string } }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string | AnthropicContentBlock[] };

export type AnthropicMessage =
  | { role: 'user'; content: string | AnthropicContentBlock[] }
  | { role: 'assistant'; content: AnthropicContentBlock[] };

function convertImagePart(part: ContentPart): AnthropicContentBlock {
  if (part.type === 'image_url') {
    try {
      const { mediaType, base64 } = parseDataUrl(part.image_url.url);
      return {
        type: 'image',
        source: { type: 'base64', media_type: mediaType, data: base64 },
      };
    } catch {
      // If not a data URL, pass through as URL reference
      return {
        type: 'image',
        source: { type: 'url', url: part.image_url.url },
      };
    }
  }
  return part;
}

function contentToAnthropicParts(content: PromptContent, prependImages?: ContentPart[]): AnthropicContentBlock[] {
  const parts: AnthropicContentBlock[] = [];

  // Prepend system images
  if (prependImages) {
    for (const img of prependImages) {
      parts.push(convertImagePart(img));
    }
  }

  if (typeof content === 'string') {
    parts.push({ type: 'text', text: content });
  } else {
    for (const part of content) {
      parts.push(convertImagePart(part));
    }
  }

  return parts;
}

export class AnthropicProvider implements ProviderAdapter<AnthropicMessage> {
  buildRequest(params: BuildRequestParams): BuildRequestResult {
    const url = params.apiUrl + '/messages';

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    };
    if (params.apiKey) {
      headers['x-api-key'] = params.apiKey;
    }

    const body: Record<string, unknown> = {
      model: params.modelName,
      messages: params.messages,
      max_tokens: params.maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS,
      ...(params.stream && { stream: true }),
      ...(params.temperature !== undefined && {
        temperature: params.temperature,
      }),
    };

    // System prompt goes in dedicated field
    if (params.systemPrompt !== undefined) {
      if (typeof params.systemPrompt === 'string') {
        body.system = params.systemPrompt;
      } else {
        // ContentPart[] — extract text only (images were already separated)
        const textParts = params.systemPrompt
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map((p) => ({ type: 'text', text: p.text }));
        body.system = textParts;
      }
    }

    // Native structured output via output_config.format
    if (params.schema) {
      body.output_config = {
        format: {
          type: 'json_schema',
          schema: enforceAdditionalProperties(params.schema.jsonSchema),
        },
      };
    }

    // Tools in Anthropic format (flat, no type:'function' wrapper)
    if (params.tools.length > 0) {
      body.tools = params.tools.map((meta) => ({
        name: meta.name,
        description: meta.description,
        input_schema: meta.parameters,
      }));
    }

    return { url, headers, body };
  }

  formatUserMessage(content: PromptContent, prependImages?: ContentPart[]): AnthropicMessage {
    const parts = contentToAnthropicParts(content, prependImages);

    // Simplify single text part
    const first = parts[0];
    if (parts.length === 1 && first.type === 'text' && !prependImages?.length) {
      return { role: 'user', content: first.text };
    }

    return { role: 'user', content: parts };
  }

  formatAssistantMessage(content: string, toolCalls: ToolCallInfo[]): AnthropicMessage {
    const contentBlocks: AnthropicContentBlock[] = [];

    if (content) {
      contentBlocks.push({ type: 'text', text: content });
    }

    for (const tc of toolCalls) {
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(tc.arguments);
      } catch {
        input = {};
      }
      contentBlocks.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.name,
        input,
      });
    }

    return { role: 'assistant', content: contentBlocks };
  }

  formatToolResults(results: ToolResultInfo[]): AnthropicMessage[] {
    // Anthropic batches all tool results in a single user message
    return [
      {
        role: 'user',
        content: results.map((tr) => {
          if (tr.images?.length) {
            const content: AnthropicContentBlock[] = [];
            if (tr.result && tr.result !== '[image]') {
              content.push({ type: 'text', text: tr.result });
            }
            for (const url of tr.images) {
              try {
                const { mediaType, base64 } = parseDataUrl(url);
                content.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } });
              } catch {
                content.push({ type: 'image', source: { type: 'url', url } });
              }
            }
            return { type: 'tool_result', tool_use_id: tr.id, content } as AnthropicContentBlock;
          }
          return { type: 'tool_result', tool_use_id: tr.id, content: tr.result } as AnthropicContentBlock;
        }),
      },
    ];
  }

  async parseResponse(
    response: Response,
    streaming: boolean,
    emitter: TooledPromptEmitter,
    chunkTimeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<ParsedResponse> {
    let content = '';
    const toolCalls: ToolCallInfo[] = [];
    let usage: Usage | undefined;

    if (streaming && response.body) {
      const reader = response.body.getReader();
      let currentToolIndex = -1;
      let inputTokens = 0;
      let outputTokens = 0;

      for await (const parsed of parseSSEStream(reader, chunkTimeoutMs, signal)) {
        switch (parsed.type) {
          case 'message_start': {
            // Initial usage from message_start event
            const u = parsed.message?.usage;
            if (u) {
              inputTokens = u.input_tokens ?? 0;
              outputTokens = u.output_tokens ?? 0;
            }
            break;
          }
          case 'content_block_start': {
            const block = parsed.content_block;
            if (block?.type === 'tool_use') {
              currentToolIndex = toolCalls.length;
              toolCalls.push({
                id: block.id || '',
                name: block.name || '',
                arguments: '',
              });
            }
            break;
          }
          case 'content_block_delta': {
            const delta = parsed.delta;
            if (delta?.type === 'text_delta' && delta.text) {
              emitter.emit('content', delta.text);
              content += delta.text;
            } else if (delta?.type === 'thinking_delta' && delta.thinking) {
              emitter.emit('thinking', delta.thinking);
            } else if (delta?.type === 'input_json_delta' && delta.partial_json !== undefined) {
              if (currentToolIndex >= 0) {
                toolCalls[currentToolIndex].arguments += delta.partial_json;
              }
            }
            break;
          }
          case 'content_block_stop':
            currentToolIndex = -1;
            break;
          case 'message_delta': {
            // Final output token count from message_delta
            const u = parsed.usage;
            if (u?.output_tokens) {
              outputTokens = u.output_tokens;
            }
            break;
          }
          case 'message_stop':
            break;
        }
      }

      if (inputTokens || outputTokens) {
        usage = {
          promptTokens: inputTokens,
          completionTokens: outputTokens,
          totalTokens: inputTokens + outputTokens,
        };
      }

      if (content) {
        emitter.emit('content', '\n');
      }
    } else {
      // Non-streaming response
      const data = (await response.json()) as {
        content?: Array<{
          type: string;
          text?: string;
          id?: string;
          name?: string;
          input?: Record<string, unknown>;
        }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };

      if (!data.content) {
        throw new Error('No response from LLM');
      }

      for (const block of data.content) {
        if (block.type === 'text' && block.text) {
          content += block.text;
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id || '',
            name: block.name || '',
            arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input || {}),
          });
        }
      }

      if (data.usage) {
        const inputTokens = data.usage.input_tokens ?? 0;
        const outputTokens = data.usage.output_tokens ?? 0;
        usage = {
          promptTokens: inputTokens,
          completionTokens: outputTokens,
          totalTokens: inputTokens + outputTokens,
        };
      }

      if (content) {
        emitter.emit('content', content + '\n');
      }
    }

    return { content, toolCalls, usage };
  }
}
