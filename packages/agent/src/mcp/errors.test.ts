import { describe, expect, it } from 'vitest';
import { InvalidClientError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { mcpErrorFields } from './errors.js';

describe('mcpErrorFields', () => {
  it.each([
    [new StreamableHTTPError(502, 'tok-1'), 'StreamableHTTPError', 502],
    [new McpError(ErrorCode.InternalError, 'tok-1'), 'McpError', ErrorCode.InternalError],
    [new InvalidClientError('Raw body: tok-1'), 'InvalidClientError', 'invalid_client'],
    [new SyntaxError('"tok-1" is not valid JSON'), 'SyntaxError', undefined],
    [new Error("can't resolve reference tok-1\n    at tok-1"), 'Error', undefined],
  ])('names the error and leaves its message out: %s', (err, errorName, errorCode) => {
    const fields = mcpErrorFields(err);
    expect(fields).toMatchObject({ errorName, errorCode });
    expect(fields.stack).toMatch(/^at .*errors\.test\.ts/);
    expect(JSON.stringify(fields)).not.toContain('tok-1');
  });

  it('gives the code of the network error behind a failed fetch', () => {
    const cause = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    expect(mcpErrorFields(new TypeError('fetch failed', { cause }))).toMatchObject({
      errorName: 'TypeError',
      causeCode: 'ECONNREFUSED',
    });
  });

  it('drops the stack when the message cannot be cut out of it, and any thrown non-error', () => {
    const changed = new Error('tok-1');
    // Node writes the stack text on first read, with the message of that moment.
    expect(changed.stack).toContain('tok-1');
    changed.message = 'something else';
    expect(mcpErrorFields(changed).stack).toBeUndefined();
    expect(mcpErrorFields('tok-1')).toEqual({ errorName: 'unknown' });
  });
});
