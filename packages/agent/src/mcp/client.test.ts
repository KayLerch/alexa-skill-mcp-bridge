import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  startHotelsWeatherServer,
  type HotelsWeatherServerHandle,
} from '@alexa-mcp-bridge/hotels-weather-mcp-server';
import { createLogger } from '@alexa-mcp-bridge/core';
import { BridgeMcpClient } from './client.js';

/**
 * The window this closes: a server that elicits without setting `relatedRequestId` sends its
 * question on the standalone SSE stream, which the client opens moments after connect. A tool
 * called inside that window has its question dropped by the SDK without an error, and the call
 * hangs until the elicitation times out. Listing tools during connect closes the window, so the
 * order of messages on the wire is the thing worth pinning.
 */

const logger = createLogger({}, { write: () => undefined });
let server: HotelsWeatherServerHandle;
let methods: string[];

beforeEach(async () => {
  methods = [];
  server = await startHotelsWeatherServer({
    port: 0,
    log: (event) => {
      if (event.msg === 'mcp' && event.dir === 'in' && event.kind === 'request') {
        methods.push(String(event.method));
      }
    },
  });
});
afterEach(async () => {
  await server.close();
});

const client = () =>
  new BridgeMcpClient({
    url: server.url,
    auth: { headers: {} },
    callTimeoutMs: 10_000,
    onElicitation: async () => ({ action: 'decline' }),
    logger,
  });

describe('BridgeMcpClient', () => {
  it('lists tools while connecting, before any tool call can run', async () => {
    const mcp = client();
    await mcp.connect();
    expect(methods).toEqual(['initialize', 'tools/list']);
    await mcp.close();
  });

  it('serves the cached tool list without a second round trip', async () => {
    const mcp = client();
    await mcp.connect();
    const first = await mcp.listTools();
    const second = await mcp.listTools();
    expect(second).toBe(first);
    expect(methods.filter((m) => m === 'tools/list')).toHaveLength(1);
    await mcp.close();
  });

  it('elicits successfully on a tool called immediately after connecting', async () => {
    const mcp = client();
    await mcp.connect();
    const result = await mcp.callTool('search_hotels', {
      destination: 'Berlin',
      checkIn: '2026-10-05',
      checkOut: '2026-10-07',
    });
    // The question was declined, so the tool says so rather than hanging.
    expect(JSON.stringify(result)).toMatch(/cancelled|guests/i);
    await mcp.close();
  });

  it('opens a new session when the server answers 404 for the old one', async () => {
    // A redeployed server has forgotten every session id; MCP says the client must start over.
    let expireNextCall = false;
    const expiring: typeof fetch = async (input, init) => {
      if (expireNextCall && typeof init?.body === 'string' && init.body.includes('"tools/call"')) {
        expireNextCall = false;
        return new Response(JSON.stringify({ error: 'session not found' }), { status: 404 });
      }
      return fetch(input, init);
    };
    const mcp = new BridgeMcpClient({
      url: server.url,
      auth: { headers: {} },
      callTimeoutMs: 10_000,
      onElicitation: async () => ({ action: 'decline' }),
      logger,
      fetch: expiring,
    });
    await mcp.connect();
    expireNextCall = true;

    const result = await mcp.callTool('get_weather', { city: 'Berlin' });

    expect(JSON.stringify(result)).toMatch(/berlin/i);
    expect(methods.filter((m) => m === 'initialize')).toHaveLength(2);
    await mcp.close();
  });

  it('re-lists tools in the background after a stale output schema, without calling the tool again', async () => {
    // The first tools/list advertises an output schema the server's tool no longer has, as a
    // warm session would after the server changed the tool. The result fails that cached schema.
    // The second tools/list is held back: a slow server must not delay the failure.
    let lists = 0;
    let releaseRelist = (): void => undefined;
    const relistHeld = new Promise<void>((resolve) => (releaseRelist = resolve));
    const staleSchema: typeof fetch = async (input, init) => {
      if (typeof init?.body !== 'string' || !init.body.includes('"tools/list"')) {
        return fetch(input, init);
      }
      lists += 1;
      if (lists > 1) {
        await relistHeld;
        return fetch(input, init);
      }
      const response = await fetch(input, init);
      const body = (await response.text()).replace(
        '"name":"get_weather",',
        '"name":"get_weather","outputSchema":{"type":"object","properties":{"forecastId":{"type":"string"}},"required":["forecastId"]},',
      );
      return new Response(body, { status: response.status, headers: response.headers });
    };
    const mcp = new BridgeMcpClient({
      url: server.url,
      auth: { headers: {} },
      callTimeoutMs: 10_000,
      onElicitation: async () => ({ action: 'decline' }),
      logger,
      fetch: staleSchema,
    });
    await mcp.connect();
    expect(
      (await mcp.listTools()).find((t) => t.name === 'get_weather')?.outputSchema,
    ).toBeDefined();

    await expect(mcp.callTool('get_weather', { city: 'Berlin' })).rejects.toThrow(/output schema/);
    expect(methods.filter((m) => m === 'tools/call')).toHaveLength(1);
    await vi.waitFor(() => expect(lists).toBe(2));
    expect(methods.filter((m) => m === 'tools/list')).toHaveLength(1);

    releaseRelist();
    await vi.waitFor(async () => {
      const tools = await mcp.listTools();
      expect(tools.find((t) => t.name === 'get_weather')?.outputSchema).toBeUndefined();
    });
    expect(methods.filter((m) => m === 'tools/list')).toHaveLength(2);

    const result = await mcp.callTool('get_weather', { city: 'Berlin' });
    expect(JSON.stringify(result)).toMatch(/berlin/i);
    expect(methods.filter((m) => m === 'initialize')).toHaveLength(1);
    await mcp.close();
  });
});
