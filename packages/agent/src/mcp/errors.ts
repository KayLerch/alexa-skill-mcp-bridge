import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { errorFields, type LogFields } from '@alexa-mcp-bridge/core';

/**
 * Log fields for an error from an MCP request. The SDK builds these four errors from what the
 * server sent, and a server or a proxy can echo the token there, so only the name and the code
 * (an HTTP status or a JSON-RPC code) are logged, without message or stack (D76). Any other
 * error is raised on this side (an unreachable host, an unsupported protocol version) and keeps
 * its message, plus the network error code Node's fetch hides in `cause`.
 */
export function mcpErrorFields(err: unknown): LogFields {
  if (err instanceof StreamableHTTPError || err instanceof McpError) {
    return { errorName: err.constructor.name, errorCode: err.code };
  }
  if (err instanceof OAuthError) return { errorName: err.name, errorCode: err.errorCode };
  if (err instanceof SyntaxError) return { errorName: err.name };
  const causeCode = err instanceof Error ? (err.cause as { code?: unknown } | undefined)?.code : '';
  return {
    ...errorFields(err),
    ...(typeof causeCode === 'string' && causeCode ? { causeCode } : {}),
  };
}
