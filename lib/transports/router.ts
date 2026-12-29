// File: lib/transports/router.ts
import {
  base64ToBytes,
  bytesToBase64,
  decryptEnvelope,
  decryptMediaChunks,
  encryptEnvelope,
  encryptMediaBytes,
  type EncryptedMediaChunk,
  generateMessageId,
  type LocalIdentity,
  signControlEnvelope,
  toPublicKeyBundle,
  verifyControlEnvelope,
} from '../crypto';
import type { ChatDatabase, MessageRecord } from '../db';
import { MeshRelayEngine, MESH_TRANSPORTS, type MeshStats } from '../meshRelay';
import {
  DEFAULT_TTL_SECONDS,
  type LocationPayload,
  type MediaDescriptor,
  PROTOCOL_VERSION,
  type TransportKind,
  type WireEnvelope,
} from '../protocol';
import type { DiscoveredPeer, TransportAdapter, TransportStatus } from './types';

export const DEFAULT_TRANSPORT_PRIORITY: TransportKind[] = [
  'wifi_direct',
  'internet',
  'bluetooth',
  'sms',
];

export interface RouterEvents {
  onMessage?: (message: MessageRecord) => void;
  onMessageStatusChanged?: (messageId: string, status: MessageRecord['status'], transport?: TransportKind) => void;
  onPeerDiscovered?: (peer: DiscoveredPeer) => void;
  onPeerConnected?: (transport: TransportKind, peerId: string) => void;
  onPeerDisconnected?: (transport: TransportKind, peerId: string) => void;
  onContactsChanged?: () => void;
  onTransportStatusChanged?: (statuses: TransportStatus[]) => void;
  onMediaCompleted?: (mediaId: string, messageId: string, bytes: Uint8Array, mimeType: string) => void;
  onLocationReceived?: (fromUsername: string, location: LocationPayload) => void;
  onMeshStatsChanged?: (stats: MeshStats) => void;
  onError?: (transport: TransportKind, message: string) => void;
}

interface IncomingMediaBuffer {
  descriptor: MediaDescriptor;
  messageId: string;
  contactUsername: string;
  chunks: Map<number, EncryptedMediaChunk>;
}

/**
 * Unified Multi-Transport Router.
 * Priority: Wi-Fi Direct -> Internet -> Bluetooth (respecting user-enabled toggles).
 * Handles offline E2EE encryption, SQLite outbox store-and-forward, deduplication,
 * chunked media assembly, and signed delivery ACKs.
 */
export class TransportRouter {
  private readonly db: ChatDatabase;
  private readonly identity: LocalIdentity;
  private readonly transports = new Map<TransportKind, TransportAdapter>();
  private readonly priority: TransportKind[];
  private readonly enabledTransports = new Set<TransportKind>();
  private readonly meshRelay: MeshRelayEngine;
  private events: RouterEvents = {};

  private discoveredPeers = new Map<string, DiscoveredPeer>();
  private pendingMediaChunks = new Map<string, Map<number, EncryptedMediaChunk>>();
  private mediaBuffers = new Map<string, IncomingMediaBuffer>();
  private flushing = false;
  private smsAutoFallback = false;

  constructor(
    db: ChatDatabase,
    identity: LocalIdentity,
    options?: {
      priority?: TransportKind[];
      events?: RouterEvents;
      smsAutoFallback?: boolean;
      meshRelayEnabled?: boolean;
      meshGatewayEnabled?: boolean;
      maxMeshBundles?: number;
    }
  ) {
    this.db = db;
    this.identity = identity;
    this.priority = options?.priority ?? DEFAULT_TRANSPORT_PRIORITY;
    this.smsAutoFallback = options?.smsAutoFallback ?? false;
    if (options?.events) {
      this.events = options.events;
    }

    this.meshRelay = new MeshRelayEngine(
      db,
      {
        sendToPeer: async (transport, peerUsername, envelope) => {
          if (!this.enabledTransports.has(transport)) return false;
          const adapter = this.transports.get(transport);
          if (!adapter || !adapter.isPeerReachable(peerUsername)) return false;
          try {
            return await adapter.sendEnvelope(peerUsername, envelope);
          } catch {
            return false;
          }
        },
        getConnectedPeers: (transport) => {
          if (!this.enabledTransports.has(transport)) return [];
          const adapter = this.transports.get(transport);
          if (!adapter) return [];
          return adapter.getStatus().connectedPeers;
        },
        isInternetOnline: () => {
          if (!this.enabledTransports.has('internet')) return false;
          const net = this.transports.get('internet');
          return net?.getStatus().state === 'connected';
        },
        onStatsChanged: (stats) => {
          this.events.onMeshStatsChanged?.(stats);
        },
      },
      {
        relayEnabled: options?.meshRelayEnabled ?? true,
        gatewayEnabled: options?.meshGatewayEnabled ?? true,
        maxBundles: options?.maxMeshBundles,
      }
    );
  }

  setMeshRelayEnabled(enabled: boolean): void {
    this.meshRelay.setRelayEnabled(enabled);
  }

  setMeshGatewayEnabled(enabled: boolean): void {
    this.meshRelay.setGatewayEnabled(enabled);
  }

  isMeshRelayEnabled(): boolean {
    return this.meshRelay.isRelayEnabled();
  }

  isMeshGatewayEnabled(): boolean {
    return this.meshRelay.isGatewayEnabled();
  }

  getMeshStats(): Promise<MeshStats> {
    return this.meshRelay.getStats();
  }

  setSmsAutoFallback(enabled: boolean): void {
    this.smsAutoFallback = enabled;
  }

  isSmsAutoFallbackEnabled(): boolean {
    return this.smsAutoFallback;
  }

  setEvents(events: RouterEvents): void {
    this.events = events;
  }

  registerTransport(adapter: TransportAdapter, enabledByDefault = true): void {
    this.transports.set(adapter.name, adapter);
    if (enabledByDefault) {
      this.enabledTransports.add(adapter.name);
    }

    adapter.setCallbacks({
      onPeerDiscovered: (peer) => {
        const key = `${peer.transport}:${peer.peerId}`;
        this.discoveredPeers.set(key, peer);
        this.events.onPeerDiscovered?.(peer);
      },
      onPeerConnected: (transport, peerId, address) => {
        this.events.onPeerConnected?.(transport, peerId);
        this.notifyStatuses();
        if (peerId !== '__server__') {
          void this.db.updateContactReachability(peerId, {
            transport,
            btAddress: transport === 'bluetooth' ? address ?? null : undefined,
            wifiDirectAddress: transport === 'wifi_direct' ? address ?? null : undefined,
          });
          // Send our signed key_bundle over direct offline link for instant contact discovery
          void this.sendKeyBundle(peerId, transport);
          void this.flushOutbox(peerId);
          if (MESH_TRANSPORTS.includes(transport)) {
            void this.meshRelay.onLocalPeerConnected(transport, peerId);
            void this.seedPendingOutboxToPeer(transport, peerId);
          }
        } else {
          void (async () => {
            await this.flushOutbox();
            await this.meshRelay.onInternetGatewayConnected();
          })();
        }
      },
      onPeerDisconnected: (transport, peerId) => {
        this.events.onPeerDisconnected?.(transport, peerId);
        this.notifyStatuses();
      },
      onEnvelopeReceived: (transport, envelope, fromPeer) => {
        void this.handleIncomingEnvelope(transport, envelope, fromPeer);
      },
      onStateChanged: () => {
        this.notifyStatuses();
      },
      onError: (transport, message) => {
        this.events.onError?.(transport, message);
      },
    });
  }

  getTransport<T extends TransportAdapter = TransportAdapter>(name: TransportKind): T | undefined {
    return this.transports.get(name) as T | undefined;
  }

  getDiscoveredPeers(): DiscoveredPeer[] {
    return Array.from(this.discoveredPeers.values()).sort(
      (a, b) => b.discoveredAt - a.discoveredAt
    );
  }

  getStatuses(): TransportStatus[] {
    const out: TransportStatus[] = [];
    for (const kind of this.priority) {
      const adapter = this.transports.get(kind);
      if (adapter) {
        out.push(adapter.getStatus());
      }
    }
    return out;
  }

  isTransportEnabled(kind: TransportKind): boolean {
    return this.enabledTransports.has(kind);
  }

  createSignedKeyBundleEnvelope(to = '*'): WireEnvelope {
    const unsigned: WireEnvelope = {
      v: PROTOCOL_VERSION,
      type: 'key_bundle',
      id: generateMessageId(),
      from: this.identity.username,
      to,
      ts: Date.now(),
      ttl: DEFAULT_TTL_SECONDS,
      hop: 0,
      keyBundle: toPublicKeyBundle(this.identity),
    };
    return signControlEnvelope(unsigned, this.identity.ed25519Priv);
  }

  async startAll(): Promise<void> {
    const bundleEnv = this.createSignedKeyBundleEnvelope('*');
    const pubBundle = toPublicKeyBundle(this.identity);
    for (const kind of this.priority) {
      if (!this.enabledTransports.has(kind)) continue;
      const adapter = this.transports.get(kind);
      if (!adapter) continue;
      try {
        await adapter.start(pubBundle, bundleEnv);
      } catch (err) {
        this.events.onError?.(kind, `Failed to start ${kind}: ${String(err)}`);
      }
    }
    this.notifyStatuses();
  }

  async stopAll(): Promise<void> {
    for (const adapter of this.transports.values()) {
      try {
        await adapter.stop();
      } catch {
        // ignore
      }
    }
    this.notifyStatuses();
  }

  async setTransportEnabled(kind: TransportKind, enabled: boolean): Promise<void> {
    const adapter = this.transports.get(kind);
    if (!adapter) return;
    if (enabled) {
      this.enabledTransports.add(kind);
      await adapter.start(toPublicKeyBundle(this.identity), this.createSignedKeyBundleEnvelope('*'));
    } else {
      this.enabledTransports.delete(kind);
      await adapter.stop();
    }
    this.notifyStatuses();
  }

  /**
   * Returns the highest-priority enabled transport that can currently reach `username`,
   * or null if the peer is currently unreachable.
   * By default skips `sms` unless `smsAutoFallback` is enabled or `includeManualSms` is true.
   */
  getBestTransportForPeer(
    username: string,
    options?: { includeManualSms?: boolean }
  ): TransportKind | null {
    const target = username.toLowerCase();
    const allowSms = this.smsAutoFallback || Boolean(options?.includeManualSms);
    for (const kind of this.priority) {
      if (!this.enabledTransports.has(kind)) continue;
      if (kind === 'sms' && !allowSms) continue;
      const adapter = this.transports.get(kind);
      if (adapter && adapter.isPeerReachable(target)) {
        return kind;
      }
    }
    return null;
  }

  async sendKeyBundle(to: string, transport?: TransportKind): Promise<boolean> {
    const env = this.createSignedKeyBundleEnvelope(to.toLowerCase());
    if (transport) {
      const adapter = this.transports.get(transport);
      if (!adapter) return false;
      return adapter.sendEnvelope(to.toLowerCase(), env);
    }
    const used = await this.dispatchEnvelope(to.toLowerCase(), env);
    return used !== null;
  }

  async sendTextMessage(
    contactUsername: string,
    text: string,
    options?: { forceTransport?: TransportKind }
  ): Promise<MessageRecord> {
    const to = contactUsername.trim().toLowerCase();
    const contact = await this.db.getContact(to);
    if (!contact) {
      throw new Error(`Unknown contact '${to}'. Add their key bundle first.`);
    }

    const id = generateMessageId();
    const ts = Date.now();
    const envelope = encryptEnvelope({
      sender: this.identity,
      recipient: {
        username: contact.username,
        ed25519Pub: contact.ed25519Pub,
        x25519Pub: contact.x25519Pub,
      },
      payload: { text },
      kind: 'text',
      id,
      ts,
    });

    const record: MessageRecord = {
      id,
      contactUsername: to,
      sender: this.identity.username,
      recipient: to,
      body: text,
      kind: 'text',
      mediaId: null,
      timestamp: ts,
      status: 'queued',
      transportUsed: null,
      isLocal: true,
    };

    await this.db.insertMessage(record);
    await this.db.enqueueOutbox({
      messageId: id,
      recipientUsername: to,
      envelopeJson: JSON.stringify(envelope),
      priority: 1,
      createdAt: ts,
    });
    this.events.onMessage?.(record);

    const usedTransport = await this.dispatchEnvelope(to, envelope, {
      forceTransport: options?.forceTransport,
    });
    if (usedTransport) {
      await this.db.removeOutbox(id);
      await this.db.updateMessageStatus(id, 'sent', usedTransport);
      record.status = 'sent';
      record.transportUsed = usedTransport;
      this.events.onMessageStatusChanged?.(id, 'sent', usedTransport);
    } else if (!options?.forceTransport) {
      // Seed into connected local mesh neighbors while keeping in local outbox until ACK
      await this.meshRelay.seedOutboxEnvelopeToMesh(envelope);
    }

    return record;
  }

  async sendQueuedMessageViaSms(messageId: string): Promise<boolean> {
    const pending = await this.db.getPendingOutboxFor();
    const item = pending.find((p) => p.messageId === messageId);
    if (!item) return false;
    let envelope: WireEnvelope;
    try {
      envelope = JSON.parse(item.envelopeJson) as WireEnvelope;
    } catch {
      return false;
    }
    const used = await this.dispatchEnvelope(item.recipientUsername, envelope, {
      forceTransport: 'sms',
    });
    if (used) {
      await this.db.removeOutbox(messageId);
      await this.db.updateMessageStatus(messageId, 'sent', used);
      this.events.onMessageStatusChanged?.(messageId, 'sent', used);
      return true;
    }
    return false;
  }

  async sendMediaMessage(
    contactUsername: string,
    fileName: string,
    mimeType: string,
    bytes: Uint8Array,
    chunkSize = 65536
  ): Promise<MessageRecord> {
    const to = contactUsername.trim().toLowerCase();
    const contact = await this.db.getContact(to);
    if (!contact) {
      throw new Error(`Unknown contact '${to}'. Add their key bundle first.`);
    }

    const mediaId = generateMessageId();
    const messageId = generateMessageId();
    const ts = Date.now();
    const encrypted = encryptMediaBytes(bytes, chunkSize);

    const descriptor: MediaDescriptor = {
      mediaId,
      fileName,
      mimeType,
      size: bytes.byteLength,
      totalChunks: encrypted.chunks.length,
      mediaKeyB64: encrypted.mediaKeyB64,
      sha256: encrypted.sha256,
    };

    await this.db.saveMediaTransfer({
      mediaId,
      messageId,
      fileName,
      mimeType,
      totalSize: bytes.byteLength,
      totalChunks: encrypted.chunks.length,
      receivedChunks: encrypted.chunks.length,
      localUri: null,
      mediaKeyB64: encrypted.mediaKeyB64,
      sha256: encrypted.sha256,
      direction: 'send',
      status: 'transferring',
    });

    const descEnvelope = encryptEnvelope({
      sender: this.identity,
      recipient: {
        username: contact.username,
        ed25519Pub: contact.ed25519Pub,
        x25519Pub: contact.x25519Pub,
      },
      payload: {
        text: fileName,
        media: descriptor,
      },
      kind: 'media',
      id: messageId,
      ts,
    });

    const record: MessageRecord = {
      id: messageId,
      contactUsername: to,
      sender: this.identity.username,
      recipient: to,
      body: fileName,
      kind: 'media',
      mediaId,
      timestamp: ts,
      status: 'queued',
      transportUsed: null,
      isLocal: true,
    };

    await this.db.insertMessage(record);
    await this.db.enqueueOutbox({
      messageId,
      recipientUsername: to,
      envelopeJson: JSON.stringify(descEnvelope),
      priority: 2,
      createdAt: ts,
    });
    this.events.onMessage?.(record);

    const usedTransport = await this.dispatchEnvelope(to, descEnvelope);
    if (usedTransport) {
      await this.db.removeOutbox(messageId);
      await this.db.updateMessageStatus(messageId, 'sent', usedTransport);
      record.status = 'sent';
      record.transportUsed = usedTransport;
      this.events.onMessageStatusChanged?.(messageId, 'sent', usedTransport);
    }

    // Dispatch or queue each encrypted chunk
    let allChunksSent = true;
    for (const chunk of encrypted.chunks) {
      const chunkId = generateMessageId();
      const chunkEnv = signControlEnvelope(
        {
          v: PROTOCOL_VERSION,
          type: 'media_chunk',
          id: chunkId,
          from: this.identity.username,
          to,
          ts: Date.now(),
          ttl: DEFAULT_TTL_SECONDS,
          hop: 0,
          mediaChunk: {
            mediaId,
            index: chunk.index,
            total: chunk.total,
            nonce: chunk.nonce,
            ciphertext: chunk.ciphertext,
          },
        },
        this.identity.ed25519Priv
      );

      const sentVia = await this.dispatchEnvelope(to, chunkEnv);
      if (!sentVia) {
        allChunksSent = false;
        await this.db.enqueueOutbox({
          messageId: chunkId,
          recipientUsername: to,
          envelopeJson: JSON.stringify(chunkEnv),
          priority: 0,
          createdAt: Date.now(),
        });
      }
    }

    if (allChunksSent) {
      await this.db.updateMediaProgress(mediaId, encrypted.chunks.length, 'completed');
    }

    return record;
  }

  async sendLocationMessage(
    contactUsername: string,
    location: LocationPayload,
    options?: { forceTransport?: TransportKind }
  ): Promise<MessageRecord> {
    const to = contactUsername.trim().toLowerCase();
    const contact = await this.db.getContact(to);
    if (!contact) {
      throw new Error(`Unknown contact '${to}'. Add their key bundle first.`);
    }

    const id = generateMessageId();
    const ts = Date.now();
    const normalizedLocation: LocationPayload = {
      ...location,
      capturedAt: location.capturedAt || ts,
    };

    const summaryLabel = normalizedLocation.sos
      ? `SOS (${normalizedLocation.lat.toFixed(5)}, ${normalizedLocation.lon.toFixed(5)})`
      : normalizedLocation.label || `${normalizedLocation.lat.toFixed(5)}, ${normalizedLocation.lon.toFixed(5)}`;

    const envelope = encryptEnvelope({
      sender: this.identity,
      recipient: {
        username: contact.username,
        ed25519Pub: contact.ed25519Pub,
        x25519Pub: contact.x25519Pub,
      },
      payload: {
        text: summaryLabel,
        location: normalizedLocation,
      },
      kind: 'location',
      id,
      ts,
    });

    const record: MessageRecord = {
      id,
      contactUsername: to,
      sender: this.identity.username,
      recipient: to,
      body: JSON.stringify(normalizedLocation),
      kind: 'location',
      mediaId: null,
      timestamp: ts,
      status: 'queued',
      transportUsed: null,
      isLocal: true,
    };

    await this.db.insertMessage(record);
    await this.db.enqueueOutbox({
      messageId: id,
      recipientUsername: to,
      envelopeJson: JSON.stringify(envelope),
      priority: normalizedLocation.sos ? 10 : 2,
      createdAt: ts,
    });
    this.events.onMessage?.(record);

    // SOS emergency pins automatically allow SMS fallback if faster transports are offline
    const usedTransport = await this.dispatchEnvelope(to, envelope, {
      forceTransport: options?.forceTransport,
      allowSms: Boolean(normalizedLocation.sos),
    });
    if (usedTransport) {
      await this.db.removeOutbox(id);
      await this.db.updateMessageStatus(id, 'sent', usedTransport);
      record.status = 'sent';
      record.transportUsed = usedTransport;
      this.events.onMessageStatusChanged?.(id, 'sent', usedTransport);
    } else if (!options?.forceTransport) {
      // Seed into connected local mesh neighbors while keeping in local outbox until ACK
      await this.meshRelay.seedOutboxEnvelopeToMesh(envelope);
    }

    return record;
  }

  async flushOutbox(recipientUsername?: string): Promise<number> {
    if (this.flushing) return 0;
    this.flushing = true;
    let flushedCount = 0;

    try {
      await this.db.pruneExpiredOutbox();
      const pending = await this.db.getPendingOutboxFor(recipientUsername);

      for (const item of pending) {
        let envelope: WireEnvelope;
        try {
          envelope = JSON.parse(item.envelopeJson) as WireEnvelope;
        } catch {
          await this.db.removeOutbox(item.messageId);
          continue;
        }

        const usedTransport = await this.dispatchEnvelope(item.recipientUsername, envelope);
        if (usedTransport) {
          await this.db.removeOutbox(item.messageId);
          flushedCount += 1;
          if (envelope.type === 'msg') {
            await this.db.updateMessageStatus(item.messageId, 'sent', usedTransport);
            this.events.onMessageStatusChanged?.(item.messageId, 'sent', usedTransport);
          }
        } else {
          const backoffMs = Math.min(60000, 1000 * Math.pow(2, item.attempts));
          await this.db.markOutboxAttempt(item.messageId, Date.now() + backoffMs);
        }
      }
    } finally {
      this.flushing = false;
    }

    return flushedCount;
  }

  private async seedPendingOutboxToPeer(
    transport: TransportKind,
    peerUsername: string
  ): Promise<void> {
    if (!this.meshRelay.isRelayEnabled()) return;
    const pending = await this.db.getPendingOutboxFor();
    for (const item of pending) {
      if (item.recipientUsername === peerUsername.toLowerCase()) continue;
      try {
        const env = JSON.parse(item.envelopeJson) as WireEnvelope;
        await this.meshRelay.seedOutboxEnvelopeToMesh(env, [
          { transport, peerUsername },
        ]);
      } catch {
        // ignore invalid json
      }
    }
  }

  async handleIncomingEnvelope(
    transport: TransportKind,
    envelope: WireEnvelope,
    fromPeer?: string
  ): Promise<boolean> {
    // 1. Deduplicate across all transports and mesh hops
    if (await this.db.hasSeenMessage(envelope.id)) {
      return false;
    }
    await this.db.markMessageSeen(envelope.id);

    const senderName = envelope.from.toLowerCase();

    // Update reachability if contact exists
    await this.db.updateContactReachability(senderName, { transport });

    // 2. Forward foreign envelopes through DTN mesh relay (zero plaintext exposure)
    if (
      envelope.type !== 'key_bundle' &&
      envelope.to.toLowerCase() !== this.identity.username &&
      envelope.to !== '*'
    ) {
      return this.meshRelay.ingestForeignEnvelope(transport, envelope, fromPeer);
    }

    switch (envelope.type) {
      case 'key_bundle': {
        if (!envelope.keyBundle) return false;
        const valid = verifyControlEnvelope(envelope, envelope.keyBundle.ed25519Pub);
        if (!valid) return false;
        await this.db.upsertContact({
          username: envelope.keyBundle.username,
          ed25519Pub: envelope.keyBundle.ed25519Pub,
          x25519Pub: envelope.keyBundle.x25519Pub,
          lastSeenAt: Date.now(),
          lastTransport: transport,
        });
        this.events.onContactsChanged?.();
        return true;
      }

      case 'ack': {
        if (!envelope.ackFor) return false;
        const sender = await this.db.getContact(senderName);
        if (!sender || !verifyControlEnvelope(envelope, sender.ed25519Pub)) {
          return false;
        }
        await this.db.removeOutbox(envelope.ackFor);
        await this.db.updateMessageStatus(envelope.ackFor, 'delivered', transport);
        this.events.onMessageStatusChanged?.(envelope.ackFor, 'delivered', transport);
        return true;
      }

      case 'msg': {
        const sender = await this.db.getContact(senderName);
        if (!sender) {
          this.events.onError?.(transport, `Received message from unknown contact '${senderName}'`);
          return false;
        }

        let payload;
        try {
          payload = decryptEnvelope(envelope, this.identity, {
            ed25519Pub: sender.ed25519Pub,
            x25519Pub: sender.x25519Pub,
          });
        } catch (err) {
          this.events.onError?.(transport, `Failed to decrypt message from ${senderName}: ${String(err)}`);
          return false;
        }

        const isMedia = Boolean(payload.media);
        const isLocation = Boolean(payload.location);
        const kind = isMedia ? 'media' : isLocation ? 'location' : 'text';
        const body = isMedia
          ? payload.media!.fileName || 'Media attachment'
          : isLocation
          ? JSON.stringify(payload.location)
          : payload.text ?? '';

        const record: MessageRecord = {
          id: envelope.id,
          contactUsername: senderName,
          sender: senderName,
          recipient: this.identity.username,
          body,
          kind,
          mediaId: payload.media?.mediaId ?? null,
          timestamp: envelope.ts,
          status: 'delivered',
          transportUsed: transport,
          isLocal: false,
        };

        await this.db.insertMessage(record);
        this.events.onMessage?.(record);

        if (payload.location) {
          this.events.onLocationReceived?.(senderName, payload.location);
        }

        if (payload.media) {
          const media = payload.media;
          await this.db.saveMediaTransfer({
            mediaId: media.mediaId,
            messageId: envelope.id,
            fileName: media.fileName,
            mimeType: media.mimeType,
            totalSize: media.size,
            totalChunks: media.totalChunks,
            receivedChunks: 0,
            localUri: null,
            mediaKeyB64: media.mediaKeyB64,
            sha256: media.sha256,
            direction: 'receive',
            status: 'transferring',
          });

          const existingChunks =
            this.pendingMediaChunks.get(media.mediaId) ?? new Map<number, EncryptedMediaChunk>();
          this.pendingMediaChunks.delete(media.mediaId);
          this.mediaBuffers.set(media.mediaId, {
            descriptor: media,
            messageId: envelope.id,
            contactUsername: senderName,
            chunks: existingChunks,
          });
          await this.tryFinalizeMedia(media.mediaId);
        }

        // Send signed delivery ACK
        const ack = signControlEnvelope(
          {
            v: PROTOCOL_VERSION,
            type: 'ack',
            id: generateMessageId(),
            from: this.identity.username,
            to: senderName,
            ts: Date.now(),
            ttl: DEFAULT_TTL_SECONDS,
            hop: 0,
            ackFor: envelope.id,
          },
          this.identity.ed25519Priv
        );
        const ackSentVia = await this.dispatchEnvelope(senderName, ack, {
          allowSms: transport === 'sms',
        });
        if (!ackSentVia) {
          // Multi-hop ACK carry-back so senders behind relays still receive ✓✓ delivered
          await this.meshRelay.seedOutboxEnvelopeToMesh(ack);
        }
        return true;
      }

      case 'media_chunk': {
        const chunk = envelope.mediaChunk;
        if (!chunk) return false;
        const sender = await this.db.getContact(senderName);
        if (!sender || !verifyControlEnvelope(envelope, sender.ed25519Pub)) {
          return false;
        }

        const encryptedChunk: EncryptedMediaChunk = {
          index: chunk.index,
          total: chunk.total,
          nonce: chunk.nonce,
          ciphertext: chunk.ciphertext,
        };

        const buf = this.mediaBuffers.get(chunk.mediaId);
        if (buf) {
          buf.chunks.set(chunk.index, encryptedChunk);
          await this.tryFinalizeMedia(chunk.mediaId);
        } else {
          // Chunk arrived before descriptor; buffer it
          const early =
            this.pendingMediaChunks.get(chunk.mediaId) ?? new Map<number, EncryptedMediaChunk>();
          early.set(chunk.index, encryptedChunk);
          this.pendingMediaChunks.set(chunk.mediaId, early);
        }
        return true;
      }

      default:
        return false;
    }
  }

  private async tryFinalizeMedia(mediaId: string): Promise<void> {
    const buf = this.mediaBuffers.get(mediaId);
    if (!buf) return;

    await this.db.updateMediaProgress(mediaId, buf.chunks.size, 'transferring');
    if (buf.chunks.size < buf.descriptor.totalChunks) return;

    try {
      const bytes = decryptMediaChunks(
        Array.from(buf.chunks.values()),
        buf.descriptor.mediaKeyB64,
        buf.descriptor.sha256
      );
      this.mediaBuffers.delete(mediaId);
      await this.db.updateMediaProgress(mediaId, buf.descriptor.totalChunks, 'completed');
      this.events.onMediaCompleted?.(
        mediaId,
        buf.messageId,
        bytes,
        buf.descriptor.mimeType
      );
    } catch (err) {
      await this.db.updateMediaProgress(mediaId, buf.chunks.size, 'failed');
      this.events.onError?.('wifi_direct', `Media integrity check failed: ${String(err)}`);
    }
  }

  private async dispatchEnvelope(
    recipientUsername: string,
    envelope: WireEnvelope,
    options?: { forceTransport?: TransportKind; allowSms?: boolean }
  ): Promise<TransportKind | null> {
    const target = recipientUsername.toLowerCase();

    if (options?.forceTransport) {
      const forced = this.transports.get(options.forceTransport);
      if (!forced || !this.enabledTransports.has(options.forceTransport)) {
        return null;
      }
      if (!forced.isPeerReachable(target)) return null;
      try {
        const sent = await forced.sendEnvelope(target, envelope);
        return sent ? options.forceTransport : null;
      } catch (err) {
        this.events.onError?.(
          options.forceTransport,
          `Send via ${options.forceTransport} failed: ${String(err)}`
        );
        return null;
      }
    }

    const allowSms = this.smsAutoFallback || Boolean(options?.allowSms);
    for (const kind of this.priority) {
      if (!this.enabledTransports.has(kind)) continue;
      if (kind === 'sms' && !allowSms) continue;
      // Never send media or key bundles over SMS; allow text, location/SOS, and ACK
      const smsAllowedType =
        envelope.type === 'ack' ||
        (envelope.type === 'msg' && ((envelope.kind ?? 'text') === 'text' || envelope.kind === 'location'));
      if (kind === 'sms' && !smsAllowedType) {
        continue;
      }
      const adapter = this.transports.get(kind);
      if (!adapter || !adapter.isPeerReachable(target)) continue;

      try {
        const sent = await adapter.sendEnvelope(target, envelope);
        if (sent) {
          return kind;
        }
      } catch (err) {
        this.events.onError?.(kind, `Send via ${kind} failed: ${String(err)}`);
        // Fall through to next transport in priority list
      }
    }
    return null;
  }

  private notifyStatuses(): void {
    this.events.onTransportStatusChanged?.(this.getStatuses());
  }
}

export { bytesToBase64, base64ToBytes };
