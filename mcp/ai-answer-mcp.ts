/**
 * SPEC-006 MCP server: web-grounded answers through the Central AI Gateway.
 *
 * Kept apart from the read-only `ai-gateway-mcp` on purpose (SPEC-006 Q2): this server has one tool, `ai_answer.ask`,
 * which spends provider budget. Every call is one `POST /api/ai/answer` with the caller's own scoped bearer token
 * (scope `ai:search`). The route, prompt version, profile and privacy class are fixed here: the question is always
 * sent as public data, so callers must not pass private material. Tool inputs are strict, unknown or identity
 * arguments are rejected before any HTTP call, and errors are a fixed message from the HTTP status.
 *
 * Configuration is the same as ai-gateway-mcp (EMPIRE_AI_GATEWAY_API, EMPIRE_TOKEN / EMPIRE_TOKEN_FILE), plus
 * EMPIRE_AI_ANSWER_TOKEN_FILE to use a separate token file that carries ai:search.
 */

import { homedir } from 'node:os';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ConfigError, ToolFailed, apiUrl, bearer, cleanToken, failure } from './ai-gateway-mcp.js';

export const ASK_TOOL = 'ai_answer.ask';
export const MAX_QUESTION_CHARS = 4_000;

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const AskArguments = z.strictObject({
  question: z.string().trim().min(1).max(MAX_QUESTION_CHARS)
    .describe('The question to answer from the live web. Public information only: never send private data.'),
  max_searches: z.number().int().min(1).max(5).optional().describe('Most web searches to run (default 3).'),
  context_size: z.enum(['low', 'medium', 'high']).optional().describe('How much search content the model reads (default medium).'),
  allowed_domains: z.array(z.string().regex(HOSTNAME)).max(20).optional()
    .describe('Only search these bare hostnames, e.g. ["goldtraders.or.th"].'),
});

type Env = Record<string, string | undefined>;

/** EMPIRE_AI_ANSWER_TOKEN_FILE wins, so ai:search can live in its own token apart from the read-only one. */
export function answerBearer(env: Env = process.env, home = homedir()): string {
  const file = (env.EMPIRE_AI_ANSWER_TOKEN_FILE ?? '').trim();
  return file ? bearer({ ...env, EMPIRE_TOKEN: undefined, EMPIRE_TOKEN_FILE: file }, home) : bearer(env, home);
}

export interface Options {
  baseUrl: string;
  token: () => string;
  fetchImpl?: typeof fetch;
}

type Citation = { title: string; url: string };

/** Answer text, then numbered sources. */
export function render(body: Record<string, unknown>): string {
  const text = typeof body.content === 'string' ? body.content : '';
  const citations = Array.isArray(body.citations) ? (body.citations as Citation[]) : [];
  const sources = citations
    .filter((c) => c && typeof c.url === 'string' && typeof c.title === 'string')
    .map((c, i) => `${i + 1}. ${c.title.replace(/\s+/g, ' ')} - ${c.url}`);
  return sources.length ? `${text}\n\nSources:\n${sources.join('\n')}` : text;
}

export function createServer({ baseUrl, token, fetchImpl = fetch }: Options): McpServer {
  const server = new McpServer(
    { name: 'ai-answer', version: '0.1.0' },
    { instructions: 'Solo Empire AI gateway: answers from a live web search with cited sources. Each call costs money; send public questions only.' },
  );

  server.registerTool(ASK_TOOL, {
    description: 'Answer a question from a live web search (Thai by default), with numbered sources. Costs a few cents per call. Public questions only.',
    inputSchema: AskArguments,
    annotations: { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
  }, async (args) => {
    try {
      let bearerToken: string;
      try {
        bearerToken = cleanToken(token());
      } catch {
        throw new ToolFailed(failure(401));
      }
      const search: Record<string, unknown> = {};
      if (args.max_searches !== undefined) search.max_searches = args.max_searches;
      if (args.context_size !== undefined) search.context_size = args.context_size;
      if (args.allowed_domains !== undefined) search.allowed_domains = args.allowed_domains;
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/api/ai/answer`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bearerToken}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'X-Empire-Channel': 'mcp',
          },
          body: JSON.stringify({
            route: 'mcp-answer',
            prompt_version: 'mcp-answer-v1',
            profile: 'balanced',
            privacy_class: 'public',
            token_budget: 4096,
            max_output_tokens: 1500,
            messages: [{ role: 'user', content: args.question }],
            ...(Object.keys(search).length ? { search } : {}),
          }),
          redirect: 'manual',
          signal: AbortSignal.timeout(120_000),
        });
      } catch {
        throw new ToolFailed(failure(503)); // never echo the transport error
      }
      if (response.status >= 300) throw new ToolFailed(failure(response.status));
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new ToolFailed(failure(502));
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ToolFailed(failure(502));
      return { content: [{ type: 'text' as const, text: render(body as Record<string, unknown>) }] };
    } catch (error) {
      const message = error instanceof ToolFailed ? error.message : failure(500);
      return { isError: true, content: [{ type: 'text' as const, text: message }] };
    }
  });

  // As in ai-gateway-mcp: validate before the SDK so a rejection never echoes the argument back.
  type CallHandler = (request: unknown, extra: unknown) => Promise<unknown>;
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, CallHandler> })._requestHandlers;
  const sdkHandler = handlers.get('tools/call');
  if (!sdkHandler) throw new Error('tools/call handler is not registered');
  const rejected = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    if (request.params.name !== ASK_TOOL) return rejected('unknown_tool');
    if (!AskArguments.safeParse(request.params.arguments ?? {}).success) return rejected('invalid_arguments');
    return (await sdkHandler(request, extra)) as never;
  });
  return server;
}

export async function main(): Promise<void> {
  let server: McpServer;
  try {
    const baseUrl = apiUrl();
    answerBearer(); // fail at start-up, not on the first call
    server = createServer({ baseUrl, token: () => answerBearer() });
  } catch (error) {
    console.error(error instanceof ConfigError ? error.message : 'configuration error');
    process.exit(1);
  }
  await server.connect(new StdioServerTransport());
}
