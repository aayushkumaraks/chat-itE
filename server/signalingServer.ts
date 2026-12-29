// File: server/signalingServer.ts
import { WebSocketServer, WebSocket } from 'ws';
import type { IdentityKeyBundle, WireEnvelope } from '../lib/protocol';

const MAX_OFFLINE_PER_USER = 200;
const OFFLINE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

interface BufferedEnvelope {
  envelope: WireEnvelope;
  queuedAt: number;
}

export interface SignalingServerHandle {
  server: WebSocketServer;
  port: number;
  url: string;
  close(): Promise<void>;
  getStats(): {
    onlineUsers: number;
    registeredUsers: number;
    queuedEnvelopes: number;
  };
}

/**
 * Self-hosted, zero-plaintext WebSocket signaling & store-and-forward E2EE relay server.
 * Never decrypts or inspects message contents; only routes opaque WireEnvelopes and public key bundles.
 */
export function createSignalingServer(port = 9000, host = '0.0.0.0'): Promise<SignalingServerHandle> {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ port, host });
    const clients = new Map<string, WebSocket>(); // username -> active socket
    const keyDirectory = new Map<string, IdentityKeyBundle>();
    const offlineQueues = new Map<string, BufferedEnvelope[]>();

    const pruneQueue = (username: string): BufferedEnvelope[] => {
      const now = Date.now();
      const q = offlineQueues.get(username) ?? [];
      const fresh = q.filter((item) => now - item.queuedAt < OFFLINE_TTL_MS);
      if (fresh.length === 0) {
        offlineQueues.delete(username);
      } else {
        offlineQueues.set(username, fresh);
      }
      return fresh;
    };

    const sendJson = (ws: WebSocket, data: unknown) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(data));
      }
    };

    wss.on('connection', (ws) => {
      let registeredUsername: string | null = null;

      ws.on('message', (raw) => {
        let msg: Record<string, any>;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          sendJson(ws, { type: 'error', message: 'Invalid JSON' });
          return;
        }

        switch (msg.type) {
          case 'register': {
            const rawName = msg.username ?? msg.payload?.username;
            const username = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
            if (!username) {
              sendJson(ws, { type: 'error', message: 'Missing username' });
              return;
            }

            // Close stale socket for same username if present
            const previous = clients.get(username);
            if (previous && previous !== ws && previous.readyState === WebSocket.OPEN) {
              previous.close(1000, 'Replaced by new connection');
            }

            registeredUsername = username;
            clients.set(username, ws);

            const bundle: IdentityKeyBundle | undefined = msg.keyBundle ?? msg.payload?.keyBundle;
            if (bundle && typeof bundle.ed25519Pub === 'string' && typeof bundle.x25519Pub === 'string') {
              keyDirectory.set(username, {
                username,
                ed25519Pub: bundle.ed25519Pub,
                x25519Pub: bundle.x25519Pub,
              });
            }

            sendJson(ws, { type: 'registered', username });

            // Immediately flush buffered offline envelopes
            const queued = pruneQueue(username);
            if (queued.length > 0) {
              offlineQueues.delete(username);
              for (const item of queued) {
                sendJson(ws, {
                  type: 'relay',
                  from: item.envelope.from,
                  envelope: item.envelope,
                  fromOfflineQueue: true,
                });
              }
            }
            break;
          }

          case 'lookup': {
            const target = typeof msg.username === 'string' ? msg.username.trim().toLowerCase() : '';
            const bundle = keyDirectory.get(target) ?? null;
            const online = clients.has(target) && clients.get(target)!.readyState === WebSocket.OPEN;
            sendJson(ws, {
              type: 'lookup_result',
              requestId: msg.requestId ?? null,
              username: target,
              found: bundle !== null,
              online,
              keyBundle: bundle,
            });
            break;
          }

          case 'signal': {
            if (!registeredUsername) {
              sendJson(ws, { type: 'error', message: 'Not registered' });
              return;
            }
            const to = typeof msg.to === 'string' ? msg.to.trim().toLowerCase() : '';
            const targetSocket = clients.get(to);
            if (targetSocket && targetSocket.readyState === WebSocket.OPEN) {
              sendJson(targetSocket, {
                type: 'signal',
                from: registeredUsername,
                payload: msg.payload,
              });
            } else {
              sendJson(ws, {
                type: 'signal_undelivered',
                to,
              });
            }
            break;
          }

          case 'relay': {
            if (!registeredUsername) {
              sendJson(ws, { type: 'error', message: 'Not registered' });
              return;
            }
            const to = typeof msg.to === 'string' ? msg.to.trim().toLowerCase() : '';
            const envelope = msg.envelope as WireEnvelope | undefined;
            if (!to || !envelope || typeof envelope.id !== 'string') {
              sendJson(ws, { type: 'error', message: 'Invalid relay payload' });
              return;
            }

            const targetSocket = clients.get(to);
            if (targetSocket && targetSocket.readyState === WebSocket.OPEN) {
              sendJson(targetSocket, {
                type: 'relay',
                from: registeredUsername,
                envelope,
              });
              sendJson(ws, {
                type: 'relay_delivered',
                id: envelope.id,
                to,
              });
            } else {
              // Buffer opaque E2EE envelope for offline delivery
              const q = pruneQueue(to);
              q.push({ envelope, queuedAt: Date.now() });
              if (q.length > MAX_OFFLINE_PER_USER) {
                q.splice(0, q.length - MAX_OFFLINE_PER_USER);
              }
              offlineQueues.set(to, q);
              sendJson(ws, {
                type: 'relay_queued',
                id: envelope.id,
                to,
              });
            }
            break;
          }

          case 'ping': {
            sendJson(ws, { type: 'pong', ts: Date.now() });
            break;
          }

          default: {
            sendJson(ws, { type: 'error', message: `Unknown message type: ${String(msg.type)}` });
          }
        }
      });

      ws.on('close', () => {
        if (registeredUsername && clients.get(registeredUsername) === ws) {
          clients.delete(registeredUsername);
        }
      });
    });

    wss.once('error', reject);
    wss.once('listening', () => {
      const addr = wss.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
      resolve({
        server: wss,
        port: boundPort,
        url: `ws://${displayHost}:${boundPort}`,
        close: () =>
          new Promise<void>((res, rej) => {
            for (const ws of wss.clients) {
              ws.terminate();
            }
            wss.close((err) => (err ? rej(err) : res()));
          }),
        getStats: () => {
          let queuedEnvelopes = 0;
          for (const q of offlineQueues.values()) {
            queuedEnvelopes += q.length;
          }
          return {
            onlineUsers: clients.size,
            registeredUsers: keyDirectory.size,
            queuedEnvelopes,
          };
        },
      });
    });
  });
}
