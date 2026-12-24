import { describe, expect, it } from 'vitest';
import { InvalidClientError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { mcpErrorFields } from './errors.js';

describe('mcpErrorFields', () => {
  it.each([
    [new StreamableHTTPError(502, 'tok-1'), { errorName: 'StreamableHTTPError', errorCode: 502 }],
    [
      new McpError(ErrorCode.InternalError, 'tok-1'),
      { errorName: 'McpError', errorCode: ErrorCode.InternalError },
    ],
    [
      new InvalidClientError('Raw body: tok-1'),
      { errorName: 'InvalidClientError', errorCode: 'invalid_client' },
    ],
    [new SyntaxError('Unexpected token, "tok-1" is not valid JSON'), { errorName: 'SyntaxError' }],
  ])('logs no server text for %o', (err, fields) => {
    expect(mcpErrorFields(err)).toEqual(fields);
  });

  it('keeps the message of a local error, and the code of the network error behind it', () => {
    const cause = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    expect(mcpErrorFields(new TypeError('fetch failed', { cause }))).toMatchObject({
      errorMessage: 'fetch failed',
      causeCode: 'ECONNREFUSED',
    });
    expect(mcpErrorFields(new Error('no cause'))).not.toHaveProperty('causeCode');
    expect(mcpErrorFields('thrown string')).toEqual({ errorMessage: 'thrown string' });
  });
});
