/**
 * @jest-environment node
 */
// File: __tests__/router.test.ts
import { generateIdentity, toPublicKeyBundle } from '../lib/crypto';
import { ChatDatabase } from '../lib/db';
import type { IdentityKeyBundle, TransportKind, WireEnvelope } from '../lib/protocol';
import { TransportRouter } from '../lib/transports/router';
import type { TransportAdapter, TransportCallbacks, TransportStatus } from '../lib/transports/types';
import { createSqlJsExecutor } from './helpers/sqlJsExecutor';

class MockTransport implements TransportAdapter {
  readonly name: TransportKind;
  readonly isSupported = true;
  callbacks: TransportCallbacks = {};
  reachable = new Set<string>();
  sent: Array<{ to: string; envelope: WireEnvelope }> = [];
  shouldThrow = false;
  onDeliver?: (to: string, envelope: WireEnvelope, via: TransportKind) => void;

  constructor(name: TransportKind) {
    this.name = name;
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
    if (this.shouldThrow) {
      throw new Error(`${this.name} link failed`);
    }
    if (!this.isPeerReachable(recipientUsername)) return false;
    this.sent.push({ to: recipientUsername, envelope });
    this.onDeliver?.(recipientUsername, envelope, this.name);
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

describe('TransportRouter multi-transport orchestration', () => {
  const aliceId = generateIdentity('alice');
  const bobId = generateIdentity('bob');

  let aliceDb: ChatDatabase;
  let bobDb: ChatDatabase;
  let closeAlice: (() => void) | undefined;
  let closeBob: (() => void) | undefined;

  beforeEach(async () => {
    const a = await createSqlJsExecutor();
    const b = await createSqlJsExecutor();
    closeAlice = a.close;
    closeBob = b.close;
    aliceDb = new ChatDatabase(a.executor);
    bobDb = new ChatDatabase(b.executor);
    await aliceDb.init();
    await bobDb.init();
    await aliceDb.saveIdentity(toPublicKeyBundle(aliceId));
    await bobDb.saveIdentity(toPublicKeyBundle(bobId));
    await aliceDb.upsertContact(toPublicKeyBundle(bobId));
    await bobDb.upsertContact(toPublicKeyBundle(aliceId));
  });

  afterEach(() => {
    closeAlice?.();
    closeBob?.();
  });

  test('prefers wifi_direct over internet and bluetooth', async () => {
    const router = new TransportRouter(aliceDb, aliceId);
    const wd = new MockTransport('wifi_direct');
    const net = new MockTransport('internet');
    const bt = new MockTransport('bluetooth');
    wd.reachable.add('bob');
    net.reachable.add('bob');
    bt.reachable.add('bob');

    router.registerTransport(wd);
    router.registerTransport(net);
    router.registerTransport(bt);

    const record = await router.sendTextMessage('bob', 'hi over fastest link');
    expect(record.transportUsed).toBe('wifi_direct');
    expect(record.status).toBe('sent');
    expect(wd.sent).toHaveLength(1);
    expect(net.sent).toHaveLength(0);
    expect(bt.sent).toHaveLength(0);
  });

  test('fails over from wifi_direct to internet to bluetooth', async () => {
    const router = new TransportRouter(aliceDb, aliceId);
    const wd = new MockTransport('wifi_direct');
    const net = new MockTransport('internet');
    const bt = new MockTransport('bluetooth');
    wd.reachable.add('bob');
    wd.shouldThrow = true;
    net.reachable.add('bob');
    net.shouldThrow = true;
    bt.reachable.add('bob');

    router.registerTransport(wd);
    router.registerTransport(net);
    router.registerTransport(bt);

    const record = await router.sendTextMessage('bob', 'fallback to bluetooth');
    expect(record.transportUsed).toBe('bluetooth');
    expect(bt.sent).toHaveLength(1);
  });

  test('queues offline message, flushes on Bluetooth connect, and receives signed ACK', async () => {
    const aliceRouter = new TransportRouter(aliceDb, aliceId);
    const bobRouter = new TransportRouter(bobDb, bobId);

    const aliceBt = new MockTransport('bluetooth');
    const bobBt = new MockTransport('bluetooth');

    aliceBt.onDeliver = (_to, env) => {
      void bobRouter.handleIncomingEnvelope('bluetooth', env);
    };
    bobBt.onDeliver = (_to, env) => {
      void aliceRouter.handleIncomingEnvelope('bluetooth', env);
    };

    aliceRouter.registerTransport(aliceBt);
    bobRouter.registerTransport(bobBt);

    // Offline send queues in SQLite outbox
    const msg = await aliceRouter.sendTextMessage('bob', 'sent while offline');
    expect(msg.status).toBe('queued');
    expect((await aliceDb.getPendingOutboxFor('bob'))).toHaveLength(1);

    // Bob comes into Bluetooth range
    aliceBt.reachable.add('bob');
    bobBt.reachable.add('alice');
    const flushed = await aliceRouter.flushOutbox('bob');
    expect(flushed).toBe(1);

    // Allow async delivery + ACK processing
    await new Promise((r) => setTimeout(r, 50));

    const bobMessages = await bobDb.getMessagesForContact('alice');
    expect(bobMessages).toHaveLength(1);
    expect(bobMessages[0].body).toBe('sent while offline');
    expect(bobMessages[0].transportUsed).toBe('bluetooth');

    const aliceMessages = await aliceDb.getMessagesForContact('bob');
    expect(aliceMessages[0].status).toBe('delivered');
    expect((await aliceDb.getPendingOutboxFor('bob'))).toHaveLength(0);
  });

  test('deduplicates identical envelopes delivered over multiple transports', async () => {
    const aliceRouter = new TransportRouter(aliceDb, aliceId);
    const bobRouter = new TransportRouter(bobDb, bobId);

    const aliceWd = new MockTransport('wifi_direct');
    aliceWd.reachable.add('bob');
    aliceRouter.registerTransport(aliceWd);

    await aliceRouter.sendTextMessage('bob', 'dedup me');
    const env = aliceWd.sent[0].envelope;

    const first = await bobRouter.handleIncomingEnvelope('wifi_direct', env);
    const second = await bobRouter.handleIncomingEnvelope('bluetooth', env);
    expect(first).toBe(true);
    expect(second).toBe(false);

    const bobMsgs = await bobDb.getMessagesForContact('alice');
    expect(bobMsgs).toHaveLength(1);
  });

  test('reassembles and decrypts chunked media across transports', async () => {
    const aliceRouter = new TransportRouter(aliceDb, aliceId);
    let completedBytes: Uint8Array | null = null;
    const bobRouter = new TransportRouter(bobDb, bobId, {
      events: {
        onMediaCompleted: (_id, _msgId, bytes) => {
          completedBytes = bytes;
        },
      },
    });

    const aliceWd = new MockTransport('wifi_direct');
    aliceWd.reachable.add('bob');
    aliceRouter.registerTransport(aliceWd);

    const payload = new Uint8Array(12000);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;

    await aliceRouter.sendMediaMessage('bob', 'photo.jpg', 'image/jpeg', payload, 4096);
    expect(aliceWd.sent.length).toBe(4); // 1 descriptor + 3 chunks

    // Deliver descriptor via wifi_direct, chunks out-of-order via bluetooth
    await bobRouter.handleIncomingEnvelope('wifi_direct', aliceWd.sent[0].envelope);
    await bobRouter.handleIncomingEnvelope('bluetooth', aliceWd.sent[3].envelope);
    await bobRouter.handleIncomingEnvelope('bluetooth', aliceWd.sent[1].envelope);
    await bobRouter.handleIncomingEnvelope('wifi_direct', aliceWd.sent[2].envelope);

    expect(completedBytes).not.toBeNull();
    expect(completedBytes).toEqual(payload);
  });
});
