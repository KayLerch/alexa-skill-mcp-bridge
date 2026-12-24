import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  ElicitRequestSchema,
  ErrorCode,
  McpError,
  type ElicitRequestParams,
  type ElicitResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Logger } from '@alexa-mcp-bridge/core';
import type { McpAuth } from './auth.js';
import { parseWidgetResource } from './resource.js';
import { parseToolResult, type McpToolResult } from './result.js';
import { alexaPlusVersionWarning, requireProtocolVersion } from './version.js';

/**
 * Thin wrapper over the MCP SDK client. It owns the session with the developer's server:
 * initialize with the elicitation capability, version check, tool list, tool calls with a
 * timeout long enough to stay parked on a spoken answer, and one reconnect after a drop.
 *
 * The raw SDK client is used instead of Strands' McpClient because the bridge needs
 * structuredContent, the negotiated protocol version, and a per-call timeout above the
 * SDK's 60 s default (plan D21; measured in spikes/strands-elicitation).
 */

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** The tool's MCP Apps widget (`_meta.ui.resourceUri`), when it declares one (D54). */
  uiResourceUri?: string;
}

export interface McpServerInfo {
  name: string;
  version?: string;
  instructions?: string;
  protocolVersion: string;
}

export type ElicitationHandler = (params: ElicitRequestParams) => Promise<ElicitResult>;

export interface BridgeMcpClientOptions {
  url: string;
  auth: McpAuth;
  /** Upper bound for one tools/call, including time parked on an elicitation. */
  callTimeoutMs: number;
  onElicitation: ElicitationHandler;
  logger: Logger;
  /** Replacement fetch (SigV4 signing for the Gateway, the account-linked token). */
  fetch?: FetchLike;
}

/** Upper bound for the background re-list after a schema mismatch; the SDK's default is 60 s. */
const RELIST_TIMEOUT_MS = 5_000;

export class BridgeMcpClient {
  private client?: Client;
  private info?: McpServerInfo;
  private tools?: McpToolDefinition[];
  private connecting?: Promise<McpServerInfo>;
  private relisting = false;
  /**
   * Widget HTML by `ui://` URI, kept for the container's life (D54): a widget is a static file
   * (servers put a content hash in the URI), so it survives reconnects. A failed read is dropped.
   */
  private readonly resources = new Map<string, Promise<string>>();

  constructor(private readonly options: BridgeMcpClientOptions) {}

  get serverInfo(): McpServerInfo | undefined {
    return this.info;
  }

  get connected(): boolean {
    return this.client !== undefined;
  }

  async connect(): Promise<McpServerInfo> {
    if (this.client && this.info) return this.info;
    if (!this.connecting) {
      this.connecting = this.open().finally(() => {
        this.connecting = undefined;
      });
    }
    return this.connecting;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    if (this.tools) return this.tools;
    return this.listToolsOn(await this.ensureClient());
  }

  private async listToolsOn(
    client: Client,
    options?: { timeout: number },
  ): Promise<McpToolDefinition[]> {
    const result = await client.listTools(undefined, options);
    const tools = result.tools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      inputSchema: t.inputSchema as Record<string, unknown>,
      ...(t.outputSchema ? { outputSchema: t.outputSchema as Record<string, unknown> } : {}),
      ...uiResourceUri(t._meta),
    }));
    // A background re-list can finish after a reconnect; the new session's list stands.
    if (this.client === client) this.tools = tools;
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpToolResult> {
    try {
      return await this.callToolOnce(name, args, options);
    } catch (err) {
      if (isOutputSchemaMismatch(err)) {
        // The server ran the tool; the SDK rejected the result against the output schema it
        // cached at tools/list, so the server's schema changed since. Calling the tool again
        // could repeat a side effect (an approval, a booking), so this call still fails, but
        // re-listing refreshes the cached schemas and later calls validate against today's.
        // Not awaited: the failure must reach the user inside the turn budget.
        this.options.logger.warn(
          'mcp tool result failed a cached output schema; re-listing tools',
          { tool: name },
        );
        void this.relistTools();
        throw err;
      }
      // 404 means the server no longer knows this session (it restarted or was redeployed);
      // MCP says the client must initialize a new one. Once, so a real 404 still surfaces.
      if (!(err instanceof StreamableHTTPError) || err.code !== 404) throw err;
      this.options.logger.warn('mcp session expired on the server; reconnecting');
      const stale = this.client;
      this.forget();
      await stale?.close().catch(() => undefined);
      return this.callToolOnce(name, args, options);
    }
  }

  private async callToolOnce(
    name: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal },
  ): Promise<McpToolResult> {
    const client = await this.ensureClient();
    const raw = await client.callTool({ name, arguments: args }, undefined, {
      timeout: this.options.callTimeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return parseToolResult(raw);
  }

  /**
   * Re-lists tools on the open session, replacing the cached list and the SDK's validators.
   * Never rejects. Known limit: the SDK keeps the first validator it compiled for a schema `$id`,
   * so a schema that changed under the same `$id` stays stale until the session is reopened.
   */
  private async relistTools(): Promise<void> {
    const client = this.client;
    if (!client || this.relisting) return;
    this.relisting = true;
    try {
      await this.listToolsOn(client, { timeout: RELIST_TIMEOUT_MS });
    } catch (err) {
      // Name and code only: the SDK puts the server's response body in the message, and a body
      // can echo the token.
      this.options.logger.warn('mcp tool re-list failed', {
        errorName: err instanceof Error ? err.name : 'unknown',
        ...(err instanceof McpError || err instanceof StreamableHTTPError
          ? { errorCode: err.code }
          : {}),
      });
    } finally {
      this.relisting = false;
    }
  }

  /** The HTML of a widget resource, read once per URI. */
  readResource(uri: string): Promise<string> {
    let html = this.resources.get(uri);
    if (!html) {
      html = this.ensureClient()
        .then((client) => client.readResource({ uri }))
        .then((raw) => parseWidgetResource(raw, uri));
      this.resources.set(uri, html);
      html.catch(() => this.resources.delete(uri));
    }
    return html;
  }

  async close(): Promise<void> {
    const client = this.client;
    this.forget();
    await client?.close().catch(() => undefined);
  }

  private async open(): Promise<McpServerInfo> {
    const { url, auth, logger } = this.options;
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      ...(auth.authProvider ? { authProvider: auth.authProvider } : {}),
      ...(Object.keys(auth.headers).length ? { requestInit: { headers: auth.headers } } : {}),
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
    });
    const client = new Client(
      { name: 'alexa-skill-mcp-bridge', version: '0.1.0' },
      { capabilities: { elicitation: { form: {} } } },
    );
    client.setRequestHandler(ElicitRequestSchema, (request) =>
      this.options.onElicitation(request.params),
    );
    transport.onclose = () => {
      if (this.client === client) {
        logger.warn('mcp transport closed; will reconnect on the next call');
        this.forget();
      }
    };

    await client.connect(transport);
    // One round trip before any tool call, always. A server that elicits without setting
    // relatedRequestId sends the question on the standalone SSE stream, which the client opens
    // moments after connect; a tool called in that window has its question dropped silently and
    // hangs until the elicitation times out. Listing tools closes the window, and the result is
    // cached, so warm-up pays for it once and a reconnect is safe too (see docs/decisions.md).
    this.tools = undefined;
    const protocolVersion = requireProtocolVersion(transport.protocolVersion);
    const server = client.getServerVersion();
    this.client = client;
    await this.listToolsOn(client);
    this.info = {
      name: server?.name ?? 'mcp-server',
      ...(server?.version ? { version: server.version } : {}),
      ...(client.getInstructions() ? { instructions: client.getInstructions() } : {}),
      protocolVersion,
    };
    logger.info('mcp connected', { server: this.info.name, protocolVersion });
    const versionWarning = alexaPlusVersionWarning(protocolVersion);
    if (versionWarning) logger.warn(versionWarning, { protocolVersion });
    return this.info;
  }

  /** Reconnects once when the transport dropped since the last call. */
  private async ensureClient(): Promise<Client> {
    if (!this.client) await this.connect();
    return this.requireClient();
  }

  private requireClient(): Client {
    const client = this.client;
    if (!client) throw new Error('MCP client is not connected');
    return client;
  }

  private forget(): void {
    this.client = undefined;
    this.info = undefined;
    this.tools = undefined;
  }
}

/**
 * The SDK's own errors when a tool result does not fit the outputSchema cached at tools/list:
 * InvalidParams for structured content that does not match, InvalidRequest for a missing one.
 * The SDK raises them on the client side; they are not a server's wording.
 */
function isOutputSchemaMismatch(error: unknown): boolean {
  if (!(error instanceof McpError)) return false;
  return (
    (error.code === ErrorCode.InvalidParams &&
      (error.message.includes("does not match the tool's output schema") ||
        error.message.includes('Failed to validate structured content'))) ||
    (error.code === ErrorCode.InvalidRequest &&
      error.message.includes('has an output schema but did not return structured content'))
  );
}

function uiResourceUri(meta: unknown): { uiResourceUri?: string } {
  const ui = (meta as { ui?: { resourceUri?: unknown } } | undefined)?.ui;
  return typeof ui?.resourceUri === 'string' ? { uiResourceUri: ui.resourceUri } : {};
}
