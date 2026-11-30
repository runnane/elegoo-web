import { createServer, type AddressInfo } from 'net';
import { describe, expect, it, vi } from 'vitest';
import { MqttBridge, SDCP_ERROR_CONNECT, SDCP_ERROR_CREATE } from '../server/mqtt-bridge.js';

// ELEG-238 (CodeQL js/stack-trace-exposure): enableVideoStreamSDCP's `error` is sent to
// an HTTP client verbatim, so it must be fixed text and never the exception's own message,
// which names the printer's address and port (or carries a stack).

/** A bridge that never touches MQTT: only the SDCP WebSocket path is exercised. */
function bridgeFor(printerIp: string): MqttBridge {
  return new MqttBridge(printerIp, 'pw', '', undefined, vi.fn() as never);
}

/** A loopback port that was just free and is now closed, so a connect is refused. */
async function closedPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe('enableVideoStreamSDCP error text', () => {
  it('reports a fixed message when the WebSocket cannot be created', async () => {
    // A space makes `ws://bad host:3030/websocket` an invalid URL, so the constructor throws.
    const result = await bridgeFor('bad host').enableVideoStreamSDCP();
    expect(result).toEqual({ success: false, error: SDCP_ERROR_CREATE });
  });

  it('reports a fixed message, not the address, when the connection is refused', async () => {
    const port = await closedPort();
    // `?x=` turns the bridge's own `:3030/websocket` suffix into a query string, so the
    // socket goes to the closed loopback port instead of 3030.
    const result = await bridgeFor(`127.0.0.1:${port}/?x=`).enableVideoStreamSDCP();
    expect(result).toEqual({ success: false, error: SDCP_ERROR_CONNECT });
    expect(JSON.stringify(result)).not.toContain(String(port));
  });
});
