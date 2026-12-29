/**
 * @jest-environment node
 */
// File: __tests__/db.test.ts
import { generateIdentity, toPublicKeyBundle } from '../lib/crypto';
import { ChatDatabase } from '../lib/db';
import { createSqlJsExecutor } from './helpers/sqlJsExecutor';

describe('ChatDatabase (real SQLite via sql.js)', () => {
  let db: ChatDatabase;
  let close: (() => void) | undefined;

  beforeEach(async () => {
    const handle = await createSqlJsExecutor();
    close = handle.close;
    db = new ChatDatabase(handle.executor);
    await db.init();
  });

  afterEach(() => {
    close?.();
  });

  test('persists and retrieves identity and contacts', async () => {
    const alice = generateIdentity('alice');
    const bob = generateIdentity('bob');
    await db.saveIdentity(toPublicKeyBundle(alice), 12345);
    expect(await db.getIdentity()).toEqual({
      ...toPublicKeyBundle(alice),
      createdAt: 12345,
    });

    await db.upsertContact({
      ...toPublicKeyBundle(bob),
      displayName: 'Bob Smith',
    });
    const stored = await db.getContact('bob');
    expect(stored?.displayName).toBe('Bob Smith');
    expect(stored?.verified).toBe(false);

    await db.markContactVerified('bob', true);
    expect((await db.getContact('bob'))?.verified).toBe(true);
  });

  test('sorts message threads strictly by numeric timestamp descending', async () => {
    // 09:05 AM today > 23:59 yesterday lexicographically would fail with HH:MM strings!
    await db.insertMessage({
      id: 'm1',
      contactUsername: 'old_peer',
      sender: 'old_peer',
      recipient: 'alice',
      body: 'from yesterday 23:59',
      kind: 'text',
      mediaId: null,
      timestamp: 1000,
      status: 'delivered',
      transportUsed: 'bluetooth',
      isLocal: false,
    });
    await db.insertMessage({
      id: 'm2',
      contactUsername: 'new_peer',
      sender: 'alice',
      recipient: 'new_peer',
      body: 'from today 09:05',
      kind: 'text',
      mediaId: null,
      timestamp: 5000,
      status: 'sent',
      transportUsed: 'wifi_direct',
      isLocal: true,
    });

    const previews = await db.getThreadPreviews();
    expect(previews.map((p) => p.contactUsername)).toEqual(['new_peer', 'old_peer']);
  });

  test('deduplicates seen messages and manages outbox expiry', async () => {
    expect(await db.hasSeenMessage('env-1')).toBe(false);
    await db.markMessageSeen('env-1');
    expect(await db.hasSeenMessage('env-1')).toBe(true);

    await db.enqueueOutbox({
      messageId: 'expired',
      recipientUsername: 'bob',
      envelopeJson: '{}',
      createdAt: 100,
      ttlMs: 50,
    });
    await db.enqueueOutbox({
      messageId: 'fresh',
      recipientUsername: 'bob',
      envelopeJson: '{}',
      createdAt: 10000,
      ttlMs: 100000,
    });

    const pending = await db.getPendingOutboxFor('bob', 20000);
    expect(pending.map((p) => p.messageId)).toEqual(['fresh']);

    const pruned = await db.pruneExpiredOutbox(20000);
    expect(pruned).toBe(1);
  });

  test('persists settings', async () => {
    expect(await db.getSetting('signaling_url', 'ws://default')).toBe('ws://default');
    await db.setSetting('signaling_url', 'ws://192.168.1.5:9000');
    expect(await db.getSetting('signaling_url')).toBe('ws://192.168.1.5:9000');
  });

  test('migrates v1 schema to v2 adding phone_number without data loss', async () => {
    const legacy = await createSqlJsExecutor();
    try {
      await legacy.executor.execAsync(`
        CREATE TABLE contacts (
          username TEXT PRIMARY KEY,
          display_name TEXT,
          ed25519_pub TEXT NOT NULL,
          x25519_pub TEXT NOT NULL,
          verified INTEGER DEFAULT 0,
          last_seen_at INTEGER DEFAULT 0,
          last_transport TEXT,
          bt_address TEXT,
          wifi_direct_address TEXT
        );
        INSERT INTO contacts (username, ed25519_pub, x25519_pub)
        VALUES ('bob', 'edpub', 'xpub');
        PRAGMA user_version = 1;
      `);

      const migratedDb = new ChatDatabase(legacy.executor);
      await migratedDb.init();

      const bob = await migratedDb.getContact('bob');
      expect(bob?.username).toBe('bob');
      expect(bob?.phoneNumber).toBeNull();

      await migratedDb.updateContactPhone('bob', '+91 98765-43210');
      const byExact = await migratedDb.findContactByPhone('+919876543210');
      const byLocal = await migratedDb.findContactByPhone('9876543210');
      expect(byExact?.username).toBe('bob');
      expect(byLocal?.username).toBe('bob');
    } finally {
      legacy.close();
    }
  });

  test('migrates v2 schema to v3 adding mesh_bundles table cleanly', async () => {
    const v2 = await createSqlJsExecutor();
    try {
      await v2.executor.execAsync(`
        CREATE TABLE contacts (
          username TEXT PRIMARY KEY,
          display_name TEXT,
          ed25519_pub TEXT NOT NULL,
          x25519_pub TEXT NOT NULL,
          verified INTEGER DEFAULT 0,
          last_seen_at INTEGER DEFAULT 0,
          last_transport TEXT,
          bt_address TEXT,
          wifi_direct_address TEXT,
          phone_number TEXT
        );
        INSERT INTO contacts (username, ed25519_pub, x25519_pub, phone_number)
        VALUES ('alice', 'ed', 'x', '+911234567890');
        PRAGMA user_version = 2;
      `);

      const upgraded = new ChatDatabase(v2.executor);
      await upgraded.init();

      expect((await upgraded.getContact('alice'))?.phoneNumber).toBe('+911234567890');
      await upgraded.upsertMeshBundle({
        messageId: 'b1',
        recipientUsername: 'charlie',
        senderUsername: 'alice',
        envelopeJson: '{}',
        hopCount: 1,
        maxHops: 5,
        priority: 2,
        receivedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      });
      expect(await upgraded.getMeshBundleCount()).toBe(1);
    } finally {
      v2.close();
    }
  });
});
