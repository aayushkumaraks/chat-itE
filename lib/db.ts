// File: lib/db.ts
import type { IdentityKeyBundle, MessageKind, MessageStatus, TransportKind } from './protocol';

export type SqlBindValue = string | number | null;

export interface SqlExecutor {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params?: SqlBindValue[]): Promise<{ changes: number; lastInsertRowId?: number }>;
  getFirstAsync<T = Record<string, unknown>>(sql: string, params?: SqlBindValue[]): Promise<T | null>;
  getAllAsync<T = Record<string, unknown>>(sql: string, params?: SqlBindValue[]): Promise<T[]>;
}

export interface StoredIdentity extends IdentityKeyBundle {
  createdAt: number;
}

export interface ContactRecord extends IdentityKeyBundle {
  displayName: string | null;
  verified: boolean;
  lastSeenAt: number;
  lastTransport: TransportKind | null;
  btAddress: string | null;
  wifiDirectAddress: string | null;
  phoneNumber: string | null;
}

export function normalizePhoneNumber(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  return hasPlus ? `+${digits}` : digits;
}

export interface MessageRecord {
  id: string;
  contactUsername: string;
  sender: string;
  recipient: string;
  body: string;
  kind: MessageKind;
  mediaId: string | null;
  timestamp: number;
  status: MessageStatus;
  transportUsed: TransportKind | null;
  isLocal: boolean;
}

export interface ThreadPreview {
  contactUsername: string;
  displayName: string | null;
  lastMessage: string;
  kind: MessageKind;
  timestamp: number;
  status: MessageStatus;
  transportUsed: TransportKind | null;
  isLocal: boolean;
}

export interface OutboxRecord {
  messageId: string;
  recipientUsername: string;
  envelopeJson: string;
  priority: number;
  attempts: number;
  nextRetryAt: number;
  createdAt: number;
  expiresAt: number;
}

export interface MediaTransferRecord {
  mediaId: string;
  messageId: string;
  fileName: string | null;
  mimeType: string | null;
  totalSize: number;
  totalChunks: number;
  receivedChunks: number;
  localUri: string | null;
  mediaKeyB64: string | null;
  sha256: string | null;
  direction: 'send' | 'receive';
  status: 'pending' | 'transferring' | 'completed' | 'failed';
}

export interface MeshBundleRecord {
  messageId: string;
  recipientUsername: string;
  senderUsername: string;
  envelopeJson: string;
  hopCount: number;
  maxHops: number;
  priority: number;
  receivedAt: number;
  expiresAt: number;
  relayedCount: number;
}

const SCHEMA_VERSION = 3;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL,
  ed25519_pub TEXT NOT NULL,
  x25519_pub TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contacts (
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

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  contact_username TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  media_id TEXT,
  timestamp INTEGER NOT NULL,
  status TEXT NOT NULL,
  transport_used TEXT,
  is_local INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_contact_ts
  ON messages (contact_username, timestamp DESC);

CREATE TABLE IF NOT EXISTS outbox (
  message_id TEXT PRIMARY KEY,
  recipient_username TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  priority INTEGER DEFAULT 0,
  attempts INTEGER DEFAULT 0,
  next_retry_at INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_recipient_retry
  ON outbox (recipient_username, next_retry_at);

CREATE TABLE IF NOT EXISTS seen_messages (
  message_id TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS media_transfers (
  media_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  file_name TEXT,
  mime_type TEXT,
  total_size INTEGER,
  total_chunks INTEGER,
  received_chunks INTEGER DEFAULT 0,
  local_uri TEXT,
  media_key_b64 TEXT,
  sha256 TEXT,
  direction TEXT,
  status TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mesh_bundles (
  message_id TEXT PRIMARY KEY,
  recipient_username TEXT NOT NULL,
  sender_username TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  hop_count INTEGER NOT NULL,
  max_hops INTEGER NOT NULL,
  priority INTEGER DEFAULT 0,
  received_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  relayed_count INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_mesh_bundles_recipient_exp
  ON mesh_bundles (recipient_username, expires_at);
`;

const MESH_BUNDLES_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS mesh_bundles (
  message_id TEXT PRIMARY KEY,
  recipient_username TEXT NOT NULL,
  sender_username TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  hop_count INTEGER NOT NULL,
  max_hops INTEGER NOT NULL,
  priority INTEGER DEFAULT 0,
  received_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  relayed_count INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_mesh_bundles_recipient_exp
  ON mesh_bundles (recipient_username, expires_at);
`;

export function createExpoSqliteExecutor(dbName = 'chatite.db'): SqlExecutor {
  // Lazy require so Node/Jest tests don't try to load native expo-sqlite
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const SQLite = require('expo-sqlite');
  let dbPromise: Promise<any> | null = null;

  const getDb = () => {
    if (!dbPromise) {
      dbPromise = SQLite.openDatabaseAsync(dbName);
    }
    return dbPromise!;
  };

  return {
    async execAsync(sql: string) {
      const db = await getDb();
      await db.execAsync(sql);
    },
    async runAsync(sql: string, params: SqlBindValue[] = []) {
      const db = await getDb();
      const res = await db.runAsync(sql, params);
      return {
        changes: res?.changes ?? 0,
        lastInsertRowId: res?.lastInsertRowId,
      };
    },
    async getFirstAsync<T>(sql: string, params: SqlBindValue[] = []) {
      const db = await getDb();
      const row = await db.getFirstAsync(sql, params);
      return (row ?? null) as T | null;
    },
    async getAllAsync<T>(sql: string, params: SqlBindValue[] = []) {
      const db = await getDb();
      const rows = await db.getAllAsync(sql, params);
      return (rows ?? []) as T[];
    },
  };
}

export class ChatDatabase {
  private readonly exec: SqlExecutor;

  constructor(executor?: SqlExecutor) {
    this.exec = executor ?? createExpoSqliteExecutor();
  }

  async init(): Promise<void> {
    const versionRow = await this.exec.getFirstAsync<{ user_version: number }>(
      'PRAGMA user_version;'
    );
    const currentVersion = versionRow?.user_version ?? 0;

    if (currentVersion === 0) {
      await this.exec.execAsync(SCHEMA_SQL);
      await this.exec.execAsync(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    } else if (currentVersion < SCHEMA_VERSION) {
      if (currentVersion < 2) {
        await this.exec.execAsync('ALTER TABLE contacts ADD COLUMN phone_number TEXT;');
      }
      if (currentVersion < 3) {
        await this.exec.execAsync(MESH_BUNDLES_MIGRATION_SQL);
      }
      await this.exec.execAsync(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }
  }

  // ---- Identity ----
  async getIdentity(): Promise<StoredIdentity | null> {
    const row = await this.exec.getFirstAsync<{
      username: string;
      ed25519_pub: string;
      x25519_pub: string;
      created_at: number;
    }>('SELECT username, ed25519_pub, x25519_pub, created_at FROM identity WHERE id = 1');

    if (!row) return null;
    return {
      username: row.username,
      ed25519Pub: row.ed25519_pub,
      x25519Pub: row.x25519_pub,
      createdAt: row.created_at,
    };
  }

  async saveIdentity(identity: IdentityKeyBundle, createdAt = Date.now()): Promise<void> {
    await this.exec.runAsync(
      `INSERT OR REPLACE INTO identity (id, username, ed25519_pub, x25519_pub, created_at)
       VALUES (1, ?, ?, ?, ?)`,
      [identity.username.toLowerCase(), identity.ed25519Pub, identity.x25519Pub, createdAt]
    );
  }

  async clearAll(): Promise<void> {
    await this.exec.execAsync(`
      DELETE FROM identity;
      DELETE FROM contacts;
      DELETE FROM messages;
      DELETE FROM outbox;
      DELETE FROM seen_messages;
      DELETE FROM media_transfers;
      DELETE FROM settings;
      DELETE FROM mesh_bundles;
    `);
  }

  // ---- Contacts ----
  async upsertContact(contact: {
    username: string;
    ed25519Pub: string;
    x25519Pub: string;
    displayName?: string | null;
    verified?: boolean;
    lastSeenAt?: number;
    lastTransport?: TransportKind | null;
    btAddress?: string | null;
    wifiDirectAddress?: string | null;
    phoneNumber?: string | null;
  }): Promise<void> {
    const username = contact.username.trim().toLowerCase();
    const existing = await this.getContact(username);
    const normalizedPhone =
      contact.phoneNumber !== undefined
        ? (contact.phoneNumber ? normalizePhoneNumber(contact.phoneNumber) || null : null)
        : existing?.phoneNumber ?? null;

    await this.exec.runAsync(
      `INSERT OR REPLACE INTO contacts
       (username, display_name, ed25519_pub, x25519_pub, verified, last_seen_at, last_transport, bt_address, wifi_direct_address, phone_number)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        username,
        contact.displayName ?? existing?.displayName ?? null,
        contact.ed25519Pub,
        contact.x25519Pub,
        (contact.verified ?? existing?.verified ?? false) ? 1 : 0,
        contact.lastSeenAt ?? existing?.lastSeenAt ?? 0,
        contact.lastTransport ?? existing?.lastTransport ?? null,
        contact.btAddress ?? existing?.btAddress ?? null,
        contact.wifiDirectAddress ?? existing?.wifiDirectAddress ?? null,
        normalizedPhone,
      ]
    );
  }

  async getContact(username: string): Promise<ContactRecord | null> {
    const row = await this.exec.getFirstAsync<{
      username: string;
      display_name: string | null;
      ed25519_pub: string;
      x25519_pub: string;
      verified: number;
      last_seen_at: number;
      last_transport: string | null;
      bt_address: string | null;
      wifi_direct_address: string | null;
      phone_number: string | null;
    }>(
      'SELECT * FROM contacts WHERE username = ?',
      [username.trim().toLowerCase()]
    );
    if (!row) return null;
    return this.mapContactRow(row);
  }

  async listContacts(): Promise<ContactRecord[]> {
    const rows = await this.exec.getAllAsync<{
      username: string;
      display_name: string | null;
      ed25519_pub: string;
      x25519_pub: string;
      verified: number;
      last_seen_at: number;
      last_transport: string | null;
      bt_address: string | null;
      wifi_direct_address: string | null;
      phone_number: string | null;
    }>('SELECT * FROM contacts ORDER BY username ASC');
    return rows.map((r) => this.mapContactRow(r));
  }

  async updateContactPhone(username: string, phoneNumber: string | null): Promise<void> {
    const normalized = phoneNumber ? normalizePhoneNumber(phoneNumber) || null : null;
    await this.exec.runAsync(
      'UPDATE contacts SET phone_number = ? WHERE username = ?',
      [normalized, username.trim().toLowerCase()]
    );
  }

  async findContactByPhone(phoneNumber: string): Promise<ContactRecord | null> {
    const normalized = normalizePhoneNumber(phoneNumber);
    if (!normalized) return null;
    const digitsOnly = normalized.replace(/\D/g, '');
    const all = await this.listContacts();

    for (const c of all) {
      if (!c.phoneNumber) continue;
      if (c.phoneNumber === normalized) return c;
    }

    if (digitsOnly.length >= 10) {
      const targetLast10 = digitsOnly.slice(-10);
      for (const c of all) {
        if (!c.phoneNumber) continue;
        const contactDigits = c.phoneNumber.replace(/\D/g, '');
        if (contactDigits.length >= 10 && contactDigits.slice(-10) === targetLast10) {
          return c;
        }
      }
    }
    return null;
  }

  async markContactVerified(username: string, verified = true): Promise<void> {
    await this.exec.runAsync(
      'UPDATE contacts SET verified = ? WHERE username = ?',
      [verified ? 1 : 0, username.trim().toLowerCase()]
    );
  }

  async updateContactReachability(
    username: string,
    info: {
      transport?: TransportKind;
      lastSeenAt?: number;
      btAddress?: string | null;
      wifiDirectAddress?: string | null;
    }
  ): Promise<void> {
    const key = username.trim().toLowerCase();
    const existing = await this.getContact(key);
    if (!existing) return;

    await this.exec.runAsync(
      `UPDATE contacts
       SET last_seen_at = ?, last_transport = ?, bt_address = ?, wifi_direct_address = ?
       WHERE username = ?`,
      [
        info.lastSeenAt ?? Date.now(),
        info.transport ?? existing.lastTransport,
        info.btAddress !== undefined ? info.btAddress : existing.btAddress,
        info.wifiDirectAddress !== undefined
          ? info.wifiDirectAddress
          : existing.wifiDirectAddress,
        key,
      ]
    );
  }

  private mapContactRow(row: {
    username: string;
    display_name: string | null;
    ed25519_pub: string;
    x25519_pub: string;
    verified: number;
    last_seen_at: number;
    last_transport: string | null;
    bt_address: string | null;
    wifi_direct_address: string | null;
    phone_number: string | null;
  }): ContactRecord {
    return {
      username: row.username,
      displayName: row.display_name,
      ed25519Pub: row.ed25519_pub,
      x25519Pub: row.x25519_pub,
      verified: row.verified === 1,
      lastSeenAt: row.last_seen_at,
      lastTransport: (row.last_transport as TransportKind | null) ?? null,
      btAddress: row.bt_address,
      wifiDirectAddress: row.wifi_direct_address,
      phoneNumber: row.phone_number ?? null,
    };
  }

  // ---- Messages ----
  async insertMessage(msg: MessageRecord): Promise<void> {
    await this.exec.runAsync(
      `INSERT OR REPLACE INTO messages
       (id, contact_username, sender, recipient, body, kind, media_id, timestamp, status, transport_used, is_local)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        msg.id,
        msg.contactUsername.toLowerCase(),
        msg.sender.toLowerCase(),
        msg.recipient.toLowerCase(),
        msg.body,
        msg.kind,
        msg.mediaId,
        msg.timestamp,
        msg.status,
        msg.transportUsed,
        msg.isLocal ? 1 : 0,
      ]
    );
  }

  async updateMessageStatus(
    messageId: string,
    status: MessageStatus,
    transportUsed?: TransportKind | null
  ): Promise<void> {
    if (transportUsed !== undefined) {
      await this.exec.runAsync(
        'UPDATE messages SET status = ?, transport_used = ? WHERE id = ?',
        [status, transportUsed, messageId]
      );
    } else {
      await this.exec.runAsync(
        'UPDATE messages SET status = ? WHERE id = ?',
        [status, messageId]
      );
    }
  }

  async getMessagesForContact(
    contactUsername: string,
    limit = 200
  ): Promise<MessageRecord[]> {
    const rows = await this.exec.getAllAsync<{
      id: string;
      contact_username: string;
      sender: string;
      recipient: string;
      body: string;
      kind: string;
      media_id: string | null;
      timestamp: number;
      status: string;
      transport_used: string | null;
      is_local: number;
    }>(
      `SELECT * FROM messages
       WHERE contact_username = ?
       ORDER BY timestamp DESC
       LIMIT ?`,
      [contactUsername.toLowerCase(), limit]
    );

    return rows.map((r) => ({
      id: r.id,
      contactUsername: r.contact_username,
      sender: r.sender,
      recipient: r.recipient,
      body: r.body,
      kind: r.kind as MessageKind,
      mediaId: r.media_id,
      timestamp: r.timestamp,
      status: r.status as MessageStatus,
      transportUsed: (r.transport_used as TransportKind | null) ?? null,
      isLocal: r.is_local === 1,
    }));
  }

  async getThreadPreviews(): Promise<ThreadPreview[]> {
    const rows = await this.exec.getAllAsync<{
      contact_username: string;
      display_name: string | null;
      body: string;
      kind: string;
      timestamp: number;
      status: string;
      transport_used: string | null;
      is_local: number;
    }>(
      `SELECT
         m.contact_username,
         c.display_name,
         m.body,
         m.kind,
         m.timestamp,
         m.status,
         m.transport_used,
         m.is_local
       FROM messages m
       LEFT JOIN contacts c ON c.username = m.contact_username
       INNER JOIN (
         SELECT contact_username, MAX(timestamp) AS max_ts
         FROM messages
         GROUP BY contact_username
       ) latest
         ON latest.contact_username = m.contact_username
        AND latest.max_ts = m.timestamp
       ORDER BY m.timestamp DESC`
    );

    // Deduplicate in case two messages share the exact same millisecond timestamp
    const seen = new Set<string>();
    const previews: ThreadPreview[] = [];
    for (const r of rows) {
      if (seen.has(r.contact_username)) continue;
      seen.add(r.contact_username);
      previews.push({
        contactUsername: r.contact_username,
        displayName: r.display_name,
        lastMessage: r.body,
        kind: r.kind as MessageKind,
        timestamp: r.timestamp,
        status: r.status as MessageStatus,
        transportUsed: (r.transport_used as TransportKind | null) ?? null,
        isLocal: r.is_local === 1,
      });
    }
    return previews;
  }

  // ---- Outbox ----
  async enqueueOutbox(item: {
    messageId: string;
    recipientUsername: string;
    envelopeJson: string;
    priority?: number;
    createdAt?: number;
    ttlMs?: number;
  }): Promise<void> {
    const now = item.createdAt ?? Date.now();
    const expiresAt = now + (item.ttlMs ?? 7 * 24 * 60 * 60 * 1000);
    await this.exec.runAsync(
      `INSERT OR REPLACE INTO outbox
       (message_id, recipient_username, envelope_json, priority, attempts, next_retry_at, created_at, expires_at)
       VALUES (?, ?, ?, ?, 0, 0, ?, ?)`,
      [
        item.messageId,
        item.recipientUsername.toLowerCase(),
        item.envelopeJson,
        item.priority ?? 0,
        now,
        expiresAt,
      ]
    );
  }

  async getPendingOutboxFor(
    recipientUsername?: string,
    now = Date.now()
  ): Promise<OutboxRecord[]> {
    const rows = recipientUsername
      ? await this.exec.getAllAsync<{
          message_id: string;
          recipient_username: string;
          envelope_json: string;
          priority: number;
          attempts: number;
          next_retry_at: number;
          created_at: number;
          expires_at: number;
        }>(
          `SELECT * FROM outbox
           WHERE recipient_username = ?
             AND next_retry_at <= ?
             AND expires_at > ?
           ORDER BY priority DESC, created_at ASC`,
          [recipientUsername.toLowerCase(), now, now]
        )
      : await this.exec.getAllAsync<{
          message_id: string;
          recipient_username: string;
          envelope_json: string;
          priority: number;
          attempts: number;
          next_retry_at: number;
          created_at: number;
          expires_at: number;
        }>(
          `SELECT * FROM outbox
           WHERE next_retry_at <= ?
             AND expires_at > ?
           ORDER BY priority DESC, created_at ASC`,
          [now, now]
        );

    return rows.map((r) => ({
      messageId: r.message_id,
      recipientUsername: r.recipient_username,
      envelopeJson: r.envelope_json,
      priority: r.priority,
      attempts: r.attempts,
      nextRetryAt: r.next_retry_at,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    }));
  }

  async markOutboxAttempt(messageId: string, nextRetryAt: number): Promise<void> {
    await this.exec.runAsync(
      `UPDATE outbox
       SET attempts = attempts + 1, next_retry_at = ?
       WHERE message_id = ?`,
      [nextRetryAt, messageId]
    );
  }

  async removeOutbox(messageId: string): Promise<void> {
    await this.exec.runAsync('DELETE FROM outbox WHERE message_id = ?', [messageId]);
  }

  async pruneExpiredOutbox(now = Date.now()): Promise<number> {
    const res = await this.exec.runAsync(
      'DELETE FROM outbox WHERE expires_at <= ?',
      [now]
    );
    return res.changes;
  }

  // ---- Deduplication ----
  async hasSeenMessage(messageId: string): Promise<boolean> {
    const row = await this.exec.getFirstAsync<{ message_id: string }>(
      'SELECT message_id FROM seen_messages WHERE message_id = ?',
      [messageId]
    );
    return row !== null;
  }

  async markMessageSeen(messageId: string, seenAt = Date.now()): Promise<void> {
    await this.exec.runAsync(
      'INSERT OR IGNORE INTO seen_messages (message_id, seen_at) VALUES (?, ?)',
      [messageId, seenAt]
    );
  }

  // ---- Media Transfers ----
  async saveMediaTransfer(record: MediaTransferRecord): Promise<void> {
    await this.exec.runAsync(
      `INSERT OR REPLACE INTO media_transfers
       (media_id, message_id, file_name, mime_type, total_size, total_chunks, received_chunks, local_uri, media_key_b64, sha256, direction, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.mediaId,
        record.messageId,
        record.fileName,
        record.mimeType,
        record.totalSize,
        record.totalChunks,
        record.receivedChunks,
        record.localUri,
        record.mediaKeyB64,
        record.sha256,
        record.direction,
        record.status,
      ]
    );
  }

  async getMediaTransfer(mediaId: string): Promise<MediaTransferRecord | null> {
    const row = await this.exec.getFirstAsync<{
      media_id: string;
      message_id: string;
      file_name: string | null;
      mime_type: string | null;
      total_size: number;
      total_chunks: number;
      received_chunks: number;
      local_uri: string | null;
      media_key_b64: string | null;
      sha256: string | null;
      direction: string;
      status: string;
    }>('SELECT * FROM media_transfers WHERE media_id = ?', [mediaId]);

    if (!row) return null;
    return {
      mediaId: row.media_id,
      messageId: row.message_id,
      fileName: row.file_name,
      mimeType: row.mime_type,
      totalSize: row.total_size,
      totalChunks: row.total_chunks,
      receivedChunks: row.received_chunks,
      localUri: row.local_uri,
      mediaKeyB64: row.media_key_b64,
      sha256: row.sha256,
      direction: row.direction as 'send' | 'receive',
      status: row.status as MediaTransferRecord['status'],
    };
  }

  async updateMediaProgress(
    mediaId: string,
    receivedChunks: number,
    status: MediaTransferRecord['status'],
    localUri?: string | null
  ): Promise<void> {
    if (localUri !== undefined) {
      await this.exec.runAsync(
        `UPDATE media_transfers
         SET received_chunks = ?, status = ?, local_uri = ?
         WHERE media_id = ?`,
        [receivedChunks, status, localUri, mediaId]
      );
    } else {
      await this.exec.runAsync(
        `UPDATE media_transfers
         SET received_chunks = ?, status = ?
         WHERE media_id = ?`,
        [receivedChunks, status, mediaId]
      );
    }
  }

  // ---- Settings ----
  async getSetting(key: string, fallback = ''): Promise<string> {
    const row = await this.exec.getFirstAsync<{ value: string }>(
      'SELECT value FROM settings WHERE key = ?',
      [key]
    );
    return row ? row.value : fallback;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.exec.runAsync(
      'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
      [key, value]
    );
  }

  // ---- DTN Mesh Store-and-Forward Bundles ----
  async upsertMeshBundle(
    bundle: Omit<MeshBundleRecord, 'relayedCount'> & { relayedCount?: number },
    maxBundles = 200
  ): Promise<void> {
    await this.exec.runAsync(
      `INSERT OR REPLACE INTO mesh_bundles
       (message_id, recipient_username, sender_username, envelope_json, hop_count, max_hops, priority, received_at, expires_at, relayed_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bundle.messageId,
        bundle.recipientUsername.trim().toLowerCase(),
        bundle.senderUsername.trim().toLowerCase(),
        bundle.envelopeJson,
        bundle.hopCount,
        bundle.maxHops,
        bundle.priority,
        bundle.receivedAt,
        bundle.expiresAt,
        bundle.relayedCount ?? 0,
      ]
    );

    // Bounded eviction: drop lowest-priority oldest bundles when over cap
    const countRow = await this.exec.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM mesh_bundles'
    );
    const total = Number(countRow?.cnt ?? 0);
    if (total > maxBundles) {
      const toEvict = total - maxBundles;
      const victims = await this.exec.getAllAsync<{ message_id: string }>(
        `SELECT message_id FROM mesh_bundles
         ORDER BY priority ASC, received_at ASC
         LIMIT ?`,
        [toEvict]
      );
      for (const v of victims) {
        await this.removeMeshBundle(v.message_id);
      }
    }
  }

  async getMeshBundlesForRecipient(
    recipientUsername: string,
    now = Date.now()
  ): Promise<MeshBundleRecord[]> {
    const rows = await this.exec.getAllAsync<{
      message_id: string;
      recipient_username: string;
      sender_username: string;
      envelope_json: string;
      hop_count: number;
      max_hops: number;
      priority: number;
      received_at: number;
      expires_at: number;
      relayed_count: number;
    }>(
      `SELECT * FROM mesh_bundles
       WHERE recipient_username = ? AND expires_at > ?
       ORDER BY priority DESC, received_at ASC`,
      [recipientUsername.trim().toLowerCase(), now]
    );
    return rows.map((r) => this.mapMeshBundleRow(r));
  }

  async getAllActiveMeshBundles(limit = 50, now = Date.now()): Promise<MeshBundleRecord[]> {
    const rows = await this.exec.getAllAsync<{
      message_id: string;
      recipient_username: string;
      sender_username: string;
      envelope_json: string;
      hop_count: number;
      max_hops: number;
      priority: number;
      received_at: number;
      expires_at: number;
      relayed_count: number;
    }>(
      `SELECT * FROM mesh_bundles
       WHERE expires_at > ?
       ORDER BY priority DESC, received_at ASC
       LIMIT ?`,
      [now, limit]
    );
    return rows.map((r) => this.mapMeshBundleRow(r));
  }

  async removeMeshBundle(messageId: string): Promise<void> {
    await this.exec.runAsync('DELETE FROM mesh_bundles WHERE message_id = ?', [messageId]);
  }

  async incrementMeshBundleRelayCount(messageId: string): Promise<void> {
    await this.exec.runAsync(
      'UPDATE mesh_bundles SET relayed_count = relayed_count + 1 WHERE message_id = ?',
      [messageId]
    );
  }

  async pruneExpiredMeshBundles(now = Date.now()): Promise<number> {
    const res = await this.exec.runAsync(
      'DELETE FROM mesh_bundles WHERE expires_at <= ?',
      [now]
    );
    return res.changes;
  }

  async getMeshBundleCount(now = Date.now()): Promise<number> {
    const row = await this.exec.getFirstAsync<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM mesh_bundles WHERE expires_at > ?',
      [now]
    );
    return Number(row?.cnt ?? 0);
  }

  private mapMeshBundleRow(row: {
    message_id: string;
    recipient_username: string;
    sender_username: string;
    envelope_json: string;
    hop_count: number;
    max_hops: number;
    priority: number;
    received_at: number;
    expires_at: number;
    relayed_count: number;
  }): MeshBundleRecord {
    return {
      messageId: row.message_id,
      recipientUsername: row.recipient_username,
      senderUsername: row.sender_username,
      envelopeJson: row.envelope_json,
      hopCount: row.hop_count,
      maxHops: row.max_hops,
      priority: row.priority,
      receivedAt: row.received_at,
      expiresAt: row.expires_at,
      relayedCount: row.relayed_count,
    };
  }
}
