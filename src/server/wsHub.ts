import type { Server as HttpServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

export class LocalWsHub {
  private readonly wss: WebSocketServer;

  constructor(server: HttpServer, onClientConnected?: (ws: WebSocket) => void) {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (ws, req) => {
      const remote = req.socket.remoteAddress ?? '';
      if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
        ws.close(1008, 'Loopback connections only');
        return;
      }
      onClientConnected?.(ws);
    });
  }

  public broadcast(event: string, payload: unknown): void {
    const message = JSON.stringify({ event, payload });
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    }
  }

  public sendTo(ws: WebSocket, event: string, payload: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ event, payload }));
    }
  }

  public close(): void {
    this.wss.close();
  }
}
