// CK1 D28: the host drops a socket that leaves a protocol Ping unanswered for 60 s. The daemon installs ws's WebSocket as
// globalThis.WebSocket (src/cli/orchestrate.ts), and the SDK opens its sockets with that class: ws answers pings itself.
import { describe, it, expect } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { AddressInfo } from 'net';

describe('CK1 D28: pings are answered', () => {
  it('a Ping from the server gets a Pong, with nothing done by the client', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => server.once('listening', () => r()));
    const port = (server.address() as AddressInfo).port;
    const pong = new Promise<Buffer>((resolve) => {
      server.once('connection', (socket) => {
        socket.once('pong', (data) => resolve(data));
        socket.ping(Buffer.from('liveness'));
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}`);   // the class the daemon makes global
    try {
      expect((await pong).toString()).toBe('liveness');
    } finally {
      client.close(1000);
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
