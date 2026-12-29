/**
 * @jest-environment node
 */
// File: __tests__/meshRelay.test.ts
import { WebSocket as NodeWebSocket } from 'ws';
import { generateIdentity, toPublicKeyBundle } from '../lib/crypto';
import { ChatDatabase } from '../lib/db';
import type { IdentityKeyBundle, TransportKind, WireEnvelope } from '../lib/protocol';
import { MeshRelayEngine } from '../lib/meshRelay';
import { InternetTransport } from '../lib/transports/internetTransport';
import { TransportRouter } from '../lib/transports/router';
import type { TransportAdapter, TransportCallbacks, TransportStatus } from '../lib/transports/types';
import { createSignalingServer } from '../server/signalingServer';
import { createSqlJsExecutor } from './helpers/sqlJsExecutor';

class MeshMockTransport implements TransportAdapter {
  readonly name: TransportKind;
  readonly isSupported = true;
  callbacks: TransportCallbacks = {};
  reachable = new Set<string>();
  sent: Array<{ to: string; envelope: WireEnvelope }> = [];
  onDeliver?: (to: string, envelope: WireEnvelope, from: string, via: TransportKind) => void;
  readonly owner: string;

  constructor(name: TransportKind, owner: string) {
    this.name = name;
    this.owner = owner;
  }

  setCallbacks(callbacks: TransportCallbacks): void {
    this.callbacks = callbacks;
  }

  async start(_identity: IdentityKeyBundle): Promise<void> {}
  async stop(): Promise<void> {}

  isPeerReachable(peerUsername: string): boolean {
    return this.reachable.has(peerUsername.toLowerCase());
  }

  async sendEnvelope(recipientUsername: string, envelope: WireEnvelope): Promise<boolean> {
    if (!this.isPeerReachable(recipientUsername)) return false;
    this.sent.push({ to: recipientUsername, envelope });
    this.onDeliver?.(recipientUsername, envelope, this.owner, this.name);
    return true;
  }

  getStatus(): TransportStatus {
    return {
      name: this.name,
      supported: true,
      enabled: true,
      state: 'connected',
      connectedPeers: Array.from(this.reachable),
      lastError: null,
    };
  }
}

async function createNode(username: string) {
  const identity = generateIdentity(username);
  const handle = await createSqlJsExecutor();
  const db = new ChatDatabase(handle.executor);
  await db.init();
  await db.saveIdentity(toPublicKeyBundle(identity));
  return { identity, db, close: handle.close };
}

describe('Phase 4 DTN Multi-Hop Mesh Relay & Internet Gateway', () => {
  test('delivers E2EE message and signed ACK across 3 hops (Alice -> Bob -> Charlie -> Bob -> Alice) with zero plaintext on relay Bob', async () => {
    const alice = await createNode('alice');
    const bob = await createNode('bob'); // Relay only — does NOT know Alice or Charlie's keys!
    const charlie = await createNode('charlie');

    try {
      await alice.db.upsertContact(toPublicKeyBundle(charlie.identity));
      await charlie.db.upsertContact(toPublicKeyBundle(alice.identity));

      const aliceRouter = new TransportRouter(alice.db, alice.identity);
      const bobRouter = new TransportRouter(bob.db, bob.identity);
      const charlieRouter = new TransportRouter(charlie.db, charlie.identity);

      const aliceBt = new MeshMockTransport('bluetooth', 'alice');
      const bobBt = new MeshMockTransport('bluetooth', 'bob');
      const bobWd = new MeshMockTransport('wifi_direct', 'bob');
      const charlieWd = new MeshMockTransport('wifi_direct', 'charlie');

      aliceBt.onDeliver = (_to, env, from) => {
        void bobRouter.handleIncomingEnvelope('bluetooth', env, from);
      };
      bobBt.onDeliver = (_to, env, from) => {
        void aliceRouter.handleIncomingEnvelope('bluetooth', env, from);
      };
      bobWd.onDeliver = (_to, env, from) => {
        void charlieRouter.handleIncomingEnvelope('wifi_direct', env, from);
      };
      charlieWd.onDeliver = (_to, env, from) => {
        void bobRouter.handleIncomingEnvelope('wifi_direct', env, from);
      };

      aliceRouter.registerTransport(aliceBt);
      bobRouter.registerTransport(bobBt);
      bobRouter.registerTransport(bobWd);
      charlieRouter.registerTransport(charlieWd);

      // Step 1: Alice is connected ONLY to relay Bob via Bluetooth (Charlie is out of range)
      aliceBt.reachable.add('bob');
      bobBt.reachable.add('alice');

      const sentMsg = await aliceRouter.sendTextMessage('charlie', 'multi-hop hello!');
      expect(sentMsg.status).toBe('queued');
      await new Promise((r) => setTimeout(r, 40));

      // Bob cached opaque bundle, zero plaintext messages in Bob's `messages` table!
      expect(await bob.db.getMeshBundleCount()).toBe(1);
      expect(await bob.db.getMessagesForContact('alice')).toHaveLength(0);
      expect(await bob.db.getMessagesForContact('charlie')).toHaveLength(0);

      // Step 2: Bob walks away from Alice and connects to Charlie over Wi-Fi Direct
      aliceBt.reachable.delete('bob');
      bobBt.reachable.delete('alice');
      bobWd.reachable.add('charlie');
      charlieWd.reachable.add('bob');
      bobWd.callbacks.onPeerConnected?.('wifi_direct', 'charlie');

      await new Promise((r) => setTimeout(r, 60));

      // Charlie decrypted Alice's message and verified Alice's Ed25519 signature!
      const charlieMsgs = await charlie.db.getMessagesForContact('alice');
      expect(charlieMsgs).toHaveLength(1);
      expect(charlieMsgs[0].body).toBe('multi-hop hello!');
      expect(charlieMsgs[0].transportUsed).toBe('wifi_direct');

      // Bob delivered message to Charlie (removed) and cached Charlie's signed ACK for Alice!
      expect(await bob.db.getMeshBundlesForRecipient('charlie')).toHaveLength(0);
      expect(await bob.db.getMeshBundlesForRecipient('alice')).toHaveLength(1);

      // Step 3: Bob returns to Alice over Bluetooth -> delivers Charlie's signed ACK
      bobWd.reachable.delete('charlie');
      charlieWd.reachable.delete('bob');
      aliceBt.reachable.add('bob');
      bobBt.reachable.add('alice');
      bobBt.callbacks.onPeerConnected?.('bluetooth', 'alice');

      await new Promise((r) => setTimeout(r, 60));

      const aliceMsgs = await alice.db.getMessagesForContact('charlie');
      expect(aliceMsgs[0].status).toBe('delivered');
      expect(await alice.db.getPendingOutboxFor('charlie')).toHaveLength(0);
      expect(await bob.db.getMeshBundleCount()).toBe(0);
    } finally {
      alice.close();
      bob.close();
      charlie.close();
    }
  });

  test('bridges cached offline mesh bundle to Internet SignalingServer gateway', async () => {
    const server = await createSignalingServer(0, '127.0.0.1');
    const alice = await createNode('alice');
    const bob = await createNode('bob'); // Internet gateway relay
    const dave = await createNode('dave');

    const makeFactory = () => (url: string) => new NodeWebSocket(url) as unknown as WebSocket;

    try {
      await alice.db.upsertContact(toPublicKeyBundle(dave.identity));
      await dave.db.upsertContact(toPublicKeyBundle(alice.identity));

      const aliceRouter = new TransportRouter(alice.db, alice.identity);
      const bobRouter = new TransportRouter(bob.db, bob.identity);
      const daveRouter = new TransportRouter(dave.db, dave.identity);

      const aliceBt = new MeshMockTransport('bluetooth', 'alice');
      aliceBt.reachable.add('bob');
      aliceBt.onDeliver = (_to, env, from) => {
        void bobRouter.handleIncomingEnvelope('bluetooth', env, from);
      };
      aliceRouter.registerTransport(aliceBt);

      // Alice sends to offline Dave via Bluetooth neighbor Bob
      await aliceRouter.sendTextMessage('dave', 'bridged from offline mesh!');
      await new Promise((r) => setTimeout(r, 40));
      expect(await bob.db.getMeshBundleCount()).toBe(1);

      // Later, Bob connects to the Internet signaling/relay server as a Gateway
      const bobNet = new InternetTransport({
        serverUrl: server.url,
        webSocketFactory: makeFactory(),
        enableWebRtc: false,
      });
      bobRouter.registerTransport(bobNet);
      await bobNet.start(toPublicKeyBundle(bob.identity));
      await new Promise((r) => setTimeout(r, 100));

      // Bob drained his local mesh cache onto the server's opaque offline queue
      expect(await bob.db.getMeshBundleCount()).toBe(0);
      expect(server.getStats().queuedEnvelopes).toBe(1);

      // Dave comes online later and receives Alice's E2EE message from the server!
      const daveNet = new InternetTransport({
        serverUrl: server.url,
        webSocketFactory: makeFactory(),
        enableWebRtc: false,
      });
      daveRouter.registerTransport(daveNet);
      await daveNet.start(toPublicKeyBundle(dave.identity));
      await new Promise((r) => setTimeout(r, 100));

      const daveMsgs = await dave.db.getMessagesForContact('alice');
      expect(daveMsgs).toHaveLength(1);
      expect(daveMsgs[0].body).toBe('bridged from offline mesh!');

      await bobNet.stop();
      await daveNet.stop();
    } finally {
      alice.close();
      bob.close();
      dave.close();
      await server.close();
    }
  });

  test('enforces hop limit, TTL expiry, bounded priority eviction, and skips media chunks', async () => {
    const relay = await createNode('relay');
    try {
      const sent: WireEnvelope[] = [];
      const engine = new MeshRelayEngine(
        relay.db,
        {
          sendToPeer: async (_t, _p, env) => {
            sent.push(env);
            return true;
          },
          getConnectedPeers: () => [],
          isInternetOnline: () => false,
        },
        { maxBundles: 2 }
      );

      const now = 1_700_000_000_000;

      // Hop exhausted -> rejected
      expect(
        await engine.ingestForeignEnvelope(
          'bluetooth',
          { v: 1, type: 'msg', id: 'hop-cap', from: 'a', to: 'b', ts: now, ttl: 3600, hop: 5, maxHops: 5, kind: 'text' },
          'a',
          now
        )
      ).toBe(false);

      // Expired TTL -> rejected
      expect(
        await engine.ingestForeignEnvelope(
          'bluetooth',
          { v: 1, type: 'msg', id: 'expired', from: 'a', to: 'b', ts: now - 10_000, ttl: 1, hop: 0, kind: 'text' },
          'a',
          now
        )
      ).toBe(false);

      // Media chunk -> rejected
      expect(
        await engine.ingestForeignEnvelope(
          'bluetooth',
          { v: 1, type: 'media_chunk', id: 'chunk-1', from: 'a', to: 'b', ts: now, ttl: 3600, hop: 0 },
          'a',
          now
        )
      ).toBe(false);

      // Bounded eviction (maxBundles = 2) keeps high-priority location/SOS over older text
      await engine.ingestForeignEnvelope(
        'bluetooth',
        { v: 1, type: 'msg', id: 'text-old', from: 'a', to: 'b', ts: now, ttl: 3600, hop: 0, kind: 'text' },
        'a',
        now + 1
      );
      await engine.ingestForeignEnvelope(
        'bluetooth',
        { v: 1, type: 'msg', id: 'sos-pin', from: 'a', to: 'b', ts: now, ttl: 3600, hop: 0, kind: 'location' },
        'a',
        now + 2
      );
      await engine.ingestForeignEnvelope(
        'bluetooth',
        { v: 1, type: 'msg', id: 'text-new', from: 'a', to: 'b', ts: now, ttl: 3600, hop: 0, kind: 'text' },
        'a',
        now + 3
      );

      const remaining = (await relay.db.getAllActiveMeshBundles(10, now + 4)).map((b) => b.messageId);
      expect(remaining).toHaveLength(2);
      expect(remaining).toContain('sos-pin');
      expect(remaining).toContain('text-new');
      expect(remaining).not.toContain('text-old');
    } finally {
      relay.close();
    }
  });

  test('opt-out meshRelayEnabled = false drops foreign envelopes', async () => {
    const bob = await createNode('bob');
    try {
      const bobRouter = new TransportRouter(bob.db, bob.identity, { meshRelayEnabled: false });
      const accepted = await bobRouter.handleIncomingEnvelope('bluetooth', {
        v: 1,
        type: 'msg',
        id: 'foreign-1',
        from: 'alice',
        to: 'charlie',
        ts: Date.now(),
        ttl: 3600,
        hop: 0,
        kind: 'text',
      });
      expect(accepted).toBe(false);
      expect(await bob.db.getMeshBundleCount()).toBe(0);
    } finally {
      bob.close();
    }
  });
});
