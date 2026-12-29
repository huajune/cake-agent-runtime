import { timingSafeEqual } from 'node:crypto';
import { Server } from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { WebSocket, WebSocketServer } from 'ws';

export const DESKTOP_PATH = '/channels/wecom-peashot/desktop';
const MAX_BYTES = 65536;

export interface DesktopWire {
  send(frame: object): void;
  disconnect(code?: number): void;
}

export interface DesktopPeer {
  receive(frame: unknown): void;
  close(): void;
}

// 使用独立 HTTPS 监听器。脚本只接一个固定设备，常规进程使用服务端签发的一次性票据。
export function attachDesktopWss(
  server: Server,
  token: string | ((token: string) => ((wire: DesktopWire) => DesktopPeer) | undefined),
  open?: (wire: DesktopWire) => DesktopPeer,
): () => void {
  if (
    !(server instanceof Server) ||
    server.listenerCount('upgrade') ||
    (typeof token === 'string' && (!open || !/^[!-~]{16,2048}$/.test(token)))
  )
    throw new Error('invalid_desktop_listener');
  const expected = typeof token === 'string' ? Buffer.from('Bearer ' + token) : undefined;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_BYTES,
    perMessageDeflate: false,
  });
  let active: WebSocket | undefined;

  function upgrade(req: IncomingMessage, stream: Duplex, head: Buffer): void {
    const reject = (status: string): void => {
      // 升级被拒后客户端可立即断开，TLS 写回失败不应成为进程级异常。
      stream.once('error', () => stream.destroy());
      stream.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    };
    const presented = Buffer.from(req.headers.authorization ?? '');
    if (
      !(req.socket instanceof TLSSocket) ||
      !req.socket.encrypted ||
      req.method !== 'GET' ||
      req.url !== DESKTOP_PATH ||
      req.headers.origin !== undefined ||
      req.headersDistinct.authorization?.length !== 1 ||
      (expected && (presented.length !== expected.length || !timingSafeEqual(presented, expected)))
    )
      return reject('401 Unauthorized');
    if (expected && active) return reject('409 Conflict');
    const create =
      typeof token === 'function'
        ? token(/^Bearer ([A-Za-z0-9_-]{43})$/.exec(presented.toString())?.[1] ?? '')
        : open;
    if (!create) return reject('401 Unauthorized');

    wss.handleUpgrade(req, stream, head, (socket) => {
      active = socket;
      let peer: DesktopPeer | undefined;
      let closed = false;
      const disconnect = (code?: number): void => {
        if (closed) return;
        closed = true;
        peer?.close();
        if (code && socket.readyState === WebSocket.OPEN) socket.close(code);
        else if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      };
      socket.once('close', () => {
        disconnect();
        if (active === socket) active = undefined;
      });
      socket.on('error', () => disconnect());
      const send = (frame: object): void => {
        const encoded = JSON.stringify(frame);
        if (
          closed ||
          socket.readyState !== WebSocket.OPEN ||
          Buffer.byteLength(encoded) > MAX_BYTES
        )
          throw new Error('desktop_frame_unavailable');
        socket.send(encoded, (err) => {
          if (err) disconnect();
        });
      };
      try {
        peer = create({ send, disconnect });
      } catch {
        return disconnect();
      }
      socket.on('message', (bytes, binary) => {
        if (closed || binary) return disconnect();
        try {
          peer.receive(JSON.parse(bytes.toString()));
        } catch {
          // 只关连接。校验错误可能包含令牌、消息或客户资料。
          disconnect();
        }
      });
    });
  }
  server.on('upgrade', upgrade);
  return () => {
    server.off('upgrade', upgrade);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
  };
}
