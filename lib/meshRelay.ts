// File: lib/meshRelay.ts
import type { ChatDatabase } from './db';
import {
  DEFAULT_MESH_MAX_HOPS,
  MAX_MESH_HOPS,
  type TransportKind,
  type WireEnvelope,
} from './protocol';

export const MESH_TRANSPORTS: TransportKind[] = ['wifi_direct', 'bluetooth'];
export const DEFAULT_MAX_MESH_BUNDLES = 200;
export const GOSSIP_BATCH_SIZE = 20;

export interface MeshStats {
  cachedBundles: number;
  relayedCount: number;
  bridgedToInternetCount: number;
}

export interface MeshRelayCallbacks {
  sendToPeer(
    transport: TransportKind,
    peerUsername: string,
    envelope: WireEnvelope
  ): Promise<boolean>;
  getConnectedPeers(transport: TransportKind): string[];
  isInternetOnline(): boolean;
  onStatsChanged?(stats: MeshStats): void;
}

export function isRelayableEnvelope(envelope: WireEnvelope): boolean {
  if (envelope.type === 'ack') return true;
  if (envelope.type === 'msg') {
    const kind = envelope.kind ?? 'text';
    // Allow text and location/SOS; exclude bulk media to protect BLE/Wi-Fi Direct relays
    return kind === 'text' || kind === 'location';
  }
  return false;
}

function getBundlePriority(envelope: WireEnvelope): number {
  if (envelope.type === 'msg' && envelope.kind === 'location') return 5;
  if (envelope.type === 'msg') return 2;
  if (envelope.type === 'ack') return 1;
  return 0;
}

/**
 * Bounded, loop-free, zero-trust DTN Store-and-Forward Mesh Relay Engine.
 * Relays opaque E2EE envelopes across Wi-Fi Direct / Bluetooth neighbors and
 * optionally bridges cached bundles to the self-hosted Internet relay when online.
 * Never decrypts or inspects message contents; `hop` is outside E2EE AAD/signatures.
 */
export class MeshRelayEngine {
  private readonly db: ChatDatabase;
  private readonly callbacks: MeshRelayCallbacks;
  private readonly maxBundles: number;
  private relayEnabled: boolean;
  private gatewayEnabled: boolean;

  private relayedCount = 0;
  private bridgedToInternetCount = 0;
  private readonly sentToPeer = new Map<string, Set<string>>();

  constructor(
    db: ChatDatabase,
    callbacks: MeshRelayCallbacks,
    options?: {
      relayEnabled?: boolean;
      gatewayEnabled?: boolean;
      maxBundles?: number;
    }
  ) {
    this.db = db;
    this.callbacks = callbacks;
    this.relayEnabled = options?.relayEnabled ?? true;
    this.gatewayEnabled = options?.gatewayEnabled ?? true;
    this.maxBundles = options?.maxBundles ?? DEFAULT_MAX_MESH_BUNDLES;
  }

  setRelayEnabled(enabled: boolean): void {
    this.relayEnabled = enabled;
    void this.emitStats();
  }

  setGatewayEnabled(enabled: boolean): void {
    this.gatewayEnabled = enabled;
    void this.emitStats();
  }

  isRelayEnabled(): boolean {
    return this.relayEnabled;
  }

  isGatewayEnabled(): boolean {
    return this.gatewayEnabled;
  }

  async getStats(): Promise<MeshStats> {
    const cachedBundles = await this.db.getMeshBundleCount();
    return {
      cachedBundles,
      relayedCount: this.relayedCount,
      bridgedToInternetCount: this.bridgedToInternetCount,
    };
  }

  private markSentToPeer(peerUsername: string, messageId: string): void {
    const key = peerUsername.toLowerCase();
    let set = this.sentToPeer.get(key);
    if (!set) {
      set = new Set<string>();
      this.sentToPeer.set(key, set);
    }
    set.add(messageId);
  }

  private hasSentToPeer(peerUsername: string, messageId: string): boolean {
    return this.sentToPeer.get(peerUsername.toLowerCase())?.has(messageId) ?? false;
  }

  private async emitStats(): Promise<void> {
    if (!this.callbacks.onStatsChanged) return;
    this.callbacks.onStatsChanged(await this.getStats());
  }

  /**
   * Handles an opaque envelope addressed to another user.
   * Returns true if delivered, bridged, or cached for store-and-forward.
   */
  async ingestForeignEnvelope(
    _incomingTransport: TransportKind,
    envelope: WireEnvelope,
    receivedFromPeer?: string,
    now = Date.now()
  ): Promise<boolean> {
    if (!this.relayEnabled) return false;
    if (!isRelayableEnvelope(envelope)) return false;

    const maxHops = Math.min(envelope.maxHops ?? DEFAULT_MESH_MAX_HOPS, MAX_MESH_HOPS);
    if (envelope.hop >= maxHops) return false;

    const expiresAt = envelope.ts + envelope.ttl * 1000;
    if (expiresAt <= now) return false;

    const recipient = envelope.to.toLowerCase();
    const sender = envelope.from.toLowerCase();
    const sourcePeer = receivedFromPeer?.toLowerCase();

    if (sourcePeer) {
      this.markSentToPeer(sourcePeer, envelope.id);
    }

    const forwarded: WireEnvelope = {
      ...envelope,
      hop: envelope.hop + 1,
      maxHops,
    };

    // 1. Direct delivery if target is currently connected on a local offline link
    for (const kind of MESH_TRANSPORTS) {
      const peers = this.callbacks.getConnectedPeers(kind).map((p) => p.toLowerCase());
      if (peers.includes(recipient)) {
        const sent = await this.callbacks.sendToPeer(kind, recipient, forwarded);
        if (sent) {
          this.markSentToPeer(recipient, envelope.id);
          this.relayedCount += 1;
          await this.emitStats();
          return true;
        }
      }
    }

    // 2. Immediate Internet Gateway bridge if enabled and online
    if (this.gatewayEnabled && this.callbacks.isInternetOnline()) {
      const bridged = await this.callbacks.sendToPeer('internet', recipient, forwarded);
      if (bridged) {
        this.relayedCount += 1;
        this.bridgedToInternetCount += 1;
        await this.emitStats();
        return true;
      }
    }

    // 3. Cache in bounded SQLite store-and-forward queue
    await this.db.upsertMeshBundle(
      {
        messageId: envelope.id,
        recipientUsername: recipient,
        senderUsername: sender,
        envelopeJson: JSON.stringify(forwarded),
        hopCount: forwarded.hop,
        maxHops,
        priority: getBundlePriority(forwarded),
        receivedAt: now,
        expiresAt,
      },
      this.maxBundles
    );

    // 4. Epidemic gossip to other currently connected offline neighbors
    let gossiped = false;
    for (const kind of MESH_TRANSPORTS) {
      const peers = this.callbacks.getConnectedPeers(kind);
      for (const peer of peers) {
        const peerLower = peer.toLowerCase();
        if (
          peerLower === sender ||
          peerLower === sourcePeer ||
          this.hasSentToPeer(peerLower, envelope.id)
        ) {
          continue;
        }
        const ok = await this.callbacks.sendToPeer(kind, peerLower, forwarded);
        if (ok) {
          this.markSentToPeer(peerLower, envelope.id);
          this.relayedCount += 1;
          gossiped = true;
        }
      }
    }
    if (gossiped) {
      await this.db.incrementMeshBundleRelayCount(envelope.id);
    }

    await this.emitStats();
    return true;
  }

  /**
   * Seeds a locally originated offline envelope (msg/location/ack) into connected
   * local mesh neighbors when no direct route to the recipient exists.
   */
  async seedOutboxEnvelopeToMesh(
    envelope: WireEnvelope,
    targetPeers?: Array<{ transport: TransportKind; peerUsername: string }>
  ): Promise<number> {
    if (!this.relayEnabled || !isRelayableEnvelope(envelope)) return 0;

    const maxHops = Math.min(envelope.maxHops ?? DEFAULT_MESH_MAX_HOPS, MAX_MESH_HOPS);
    if (envelope.hop >= maxHops) return 0;

    const recipient = envelope.to.toLowerCase();
    const forwarded: WireEnvelope = {
      ...envelope,
      hop: envelope.hop + 1,
      maxHops,
    };

    const candidates: Array<{ transport: TransportKind; peerUsername: string }> =
      targetPeers ??
      MESH_TRANSPORTS.flatMap((kind) =>
        this.callbacks.getConnectedPeers(kind).map((peerUsername) => ({
          transport: kind,
          peerUsername,
        }))
      );

    let seeded = 0;
    for (const { transport, peerUsername } of candidates) {
      const peerLower = peerUsername.toLowerCase();
      if (peerLower === recipient || this.hasSentToPeer(peerLower, envelope.id)) {
        continue;
      }
      const ok = await this.callbacks.sendToPeer(transport, peerLower, forwarded);
      if (ok) {
        this.markSentToPeer(peerLower, envelope.id);
        this.relayedCount += 1;
        seeded += 1;
      }
    }

    if (seeded > 0) {
      await this.emitStats();
    }
    return seeded;
  }

  /**
   * Called when a local Wi-Fi Direct or Bluetooth neighbor connects:
   * 1. Delivers cached bundles addressed specifically to that peer (and deletes them).
   * 2. Gossips up to GOSSIP_BATCH_SIZE carry-forward bundles to the peer.
   */
  async onLocalPeerConnected(
    transport: TransportKind,
    peerUsername: string,
    now = Date.now()
  ): Promise<number> {
    if (!this.relayEnabled) return 0;
    if (!MESH_TRANSPORTS.includes(transport)) return 0;

    const peerLower = peerUsername.toLowerCase();
    await this.db.pruneExpiredMeshBundles(now);
    let sentCount = 0;

    // 1. Direct delivery for bundles addressed to this peer
    const addressed = await this.db.getMeshBundlesForRecipient(peerLower, now);
    for (const bundle of addressed) {
      let envelope: WireEnvelope;
      try {
        envelope = JSON.parse(bundle.envelopeJson) as WireEnvelope;
      } catch {
        await this.db.removeMeshBundle(bundle.messageId);
        continue;
      }
      const ok = await this.callbacks.sendToPeer(transport, peerLower, envelope);
      if (ok) {
        this.markSentToPeer(peerLower, bundle.messageId);
        await this.db.removeMeshBundle(bundle.messageId);
        this.relayedCount += 1;
        sentCount += 1;
      }
    }

    // 2. Epidemic carry-forward gossip to this neighbor
    const active = await this.db.getAllActiveMeshBundles(GOSSIP_BATCH_SIZE, now);
    for (const bundle of active) {
      if (
        bundle.recipientUsername === peerLower ||
        bundle.senderUsername === peerLower ||
        this.hasSentToPeer(peerLower, bundle.messageId)
      ) {
        continue;
      }
      let envelope: WireEnvelope;
      try {
        envelope = JSON.parse(bundle.envelopeJson) as WireEnvelope;
      } catch {
        await this.db.removeMeshBundle(bundle.messageId);
        continue;
      }
      const ok = await this.callbacks.sendToPeer(transport, peerLower, envelope);
      if (ok) {
        this.markSentToPeer(peerLower, bundle.messageId);
        await this.db.incrementMeshBundleRelayCount(bundle.messageId);
        this.relayedCount += 1;
        sentCount += 1;
      }
    }

    await this.emitStats();
    return sentCount;
  }

  /**
   * Called when Internet transport comes online: bridges all cached offline
   * E2EE bundles onto the zero-plaintext signaling/relay server.
   */
  async onInternetGatewayConnected(now = Date.now()): Promise<number> {
    if (!this.relayEnabled || !this.gatewayEnabled || !this.callbacks.isInternetOnline()) {
      return 0;
    }

    await this.db.pruneExpiredMeshBundles(now);
    const active = await this.db.getAllActiveMeshBundles(this.maxBundles, now);
    let bridged = 0;

    for (const bundle of active) {
      let envelope: WireEnvelope;
      try {
        envelope = JSON.parse(bundle.envelopeJson) as WireEnvelope;
      } catch {
        await this.db.removeMeshBundle(bundle.messageId);
        continue;
      }
      const ok = await this.callbacks.sendToPeer('internet', bundle.recipientUsername, envelope);
      if (ok) {
        await this.db.removeMeshBundle(bundle.messageId);
        this.relayedCount += 1;
        this.bridgedToInternetCount += 1;
        bridged += 1;
      }
    }

    if (bridged > 0) {
      await this.emitStats();
    }
    return bridged;
  }
}
