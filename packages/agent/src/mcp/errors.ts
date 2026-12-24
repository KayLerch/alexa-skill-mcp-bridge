import type { LogFields } from '@alexa-mcp-bridge/core';

/**
 * Log fields for an error from an MCP request, without its message (D76). The SDK puts what the
 * server sent into many messages (a response body, a JSON-RPC error, a schema reference), and a
 * server or a proxy can echo the token there. The name, the code (an HTTP status, a JSON-RPC,
 * OAuth or system code), the network code Node's fetch hides in `cause`, and the stack frames
 * say what failed and where.
 */
export function mcpErrorFields(err: unknown): LogFields {
  if (!(err instanceof Error)) return { errorName: 'unknown' };
  const { code, errorCode } = err as { code?: unknown; errorCode?: unknown };
  const causeCode = (err.cause as { code?: unknown } | null | undefined)?.code;
  return {
    // Some SDK errors never set `name`.
    errorName: err.name === 'Error' ? err.constructor.name : err.name,
    errorCode: code ?? errorCode,
    causeCode,
    stack: framesOf(err),
  };
}

/** The stack after its first part, which repeats the message; nothing when it cannot be split. */
function framesOf(err: Error): string | undefined {
  const at = err.stack?.indexOf(err.message) ?? -1;
  return at < 0 ? undefined : err.stack?.slice(at + err.message.length).trim();
}
