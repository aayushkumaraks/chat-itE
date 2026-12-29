// File: lib/transports/wifiDirectTransport.ts
import type { EventSubscription } from 'expo-modules-core';
import { getChatiteNativeModule } from '../../modules/chatite-native';
import type { IdentityKeyBundle, WireEnvelope } from '../protocol';
import { isWireEnvelope } from '../protocol';
import type {
  TransportAdapter,
  TransportCallbacks,
  TransportState,
  TransportStatus,
} from './types';

export class WifiDirectTransport implements TransportAdapter {
  readonly name = 'wifi_direct' as const;
  private callbacks: TransportCallbacks = {};
  private subscriptions: EventSubscription[] = [];
  private connectedPeers = new Set<string>();
  private state: TransportState = 'idle';
  private enabled = false;
  private lastError: string | null = null;

  get isSupported(): boolean {
    const mod = getChatiteNativeModule();
    if (!mod) return false;
    try {
      return Boolean(mod.getCapabilities().wifiDirect);
    } catch {
      return false;
    }
  }

  setCallbacks(callbacks: TransportCallbacks): void {
    this.callbacks = callbacks;
  }

  async start(identity: IdentityKeyBundle, keyBundleEnvelope?: WireEnvelope): Promise<void> {
    const mod = getChatiteNativeModule();
    if (!mod) {
      this.state = 'disabled';
      this.lastError = 'Native Wi-Fi Direct module unavailable (Android build required)';
      this.callbacks.onStateChanged?.(this.name, this.state);
      return;
    }

    this.enabled = true;
    this.state = 'starting';
    this.lastError = null;
    this.bindListeners();

    const bundleJson = keyBundleEnvelope ? JSON.stringify(keyBundleEnvelope) : null;
    await mod.startService();
    await mod.startWifiDirectDiscovery(
      identity.username,
      identity.ed25519Pub.slice(0, 24),
      bundleJson
    );
    this.state = 'discovering';
    this.callbacks.onStateChanged?.(this.name, this.state);
  }

  async stop(): Promise<void> {
    const mod = getChatiteNativeModule();
    this.enabled = false;
    this.unbindListeners();
    this.connectedPeers.clear();
    if (mod) {
      await mod.stopWifiDirectDiscovery();
    }
    this.state = 'idle';
    this.callbacks.onStateChanged?.(this.name, this.state);
  }

  async connectPeer(address: string): Promise<void> {
    const mod = getChatiteNativeModule();
    if (!mod) return;
    await mod.connectWifiDirectPeer(address);
  }

  isPeerReachable(peerUsername: string): boolean {
    return this.connectedPeers.has(peerUsername.toLowerCase());
  }

  async sendEnvelope(recipientUsername: string, envelope: WireEnvelope): Promise<boolean> {
    const mod = getChatiteNativeModule();
    if (!mod) return false;
    return mod.sendWifiDirectPacket(
      recipientUsername.toLowerCase(),
      JSON.stringify(envelope)
    );
  }

  getStatus(): TransportStatus {
    return {
      name: this.name,
      supported: this.isSupported,
      enabled: this.enabled,
      state: this.state,
      connectedPeers: Array.from(this.connectedPeers),
      lastError: this.lastError,
    };
  }

  private bindListeners(): void {
    const mod = getChatiteNativeModule();
    if (!mod || this.subscriptions.length > 0) return;

    this.subscriptions.push(
      mod.addListener('onPeerDiscovered', (event) => {
        if (event.transport !== 'wifi_direct') return;
        this.callbacks.onPeerDiscovered?.({
          transport: 'wifi_direct',
          peerId: event.peerId,
          username: event.username,
          address: event.address,
          discoveredAt: Date.now(),
        });
      }),
      mod.addListener('onPeerConnected', (event) => {
        if (event.transport !== 'wifi_direct') return;
        this.connectedPeers.add(event.peerId.toLowerCase());
        this.callbacks.onPeerConnected?.('wifi_direct', event.peerId.toLowerCase(), event.address);
      }),
      mod.addListener('onPeerDisconnected', (event) => {
        if (event.transport !== 'wifi_direct') return;
        this.connectedPeers.delete(event.peerId.toLowerCase());
        this.callbacks.onPeerDisconnected?.('wifi_direct', event.peerId.toLowerCase());
      }),
      mod.addListener('onPacketReceived', (event) => {
        if (event.transport !== 'wifi_direct') return;
        try {
          const parsed = JSON.parse(event.envelopeJson);
          if (isWireEnvelope(parsed)) {
            this.connectedPeers.add(parsed.from.toLowerCase());
            this.callbacks.onEnvelopeReceived?.('wifi_direct', parsed, event.fromPeer);
          }
        } catch (err) {
          this.lastError = `Malformed Wi-Fi Direct packet: ${String(err)}`;
        }
      }),
      mod.addListener('onTransportStateChanged', (event) => {
        if (event.transport !== 'wifi_direct') return;
        this.state = mapNativeState(event.state);
        this.callbacks.onStateChanged?.('wifi_direct', this.state);
      }),
      mod.addListener('onTransportError', (event) => {
        if (event.transport !== 'wifi_direct') return;
        this.lastError = event.message;
        this.callbacks.onError?.('wifi_direct', event.message);
      })
    );
  }

  private unbindListeners(): void {
    for (const sub of this.subscriptions) {
      sub.remove();
    }
    this.subscriptions = [];
  }
}

function mapNativeState(raw: string): TransportState {
  switch (raw) {
    case 'advertising':
      return 'advertising';
    case 'discovering':
      return 'discovering';
    case 'connected_owner':
    case 'connected_client':
      return 'connected';
    case 'connecting':
      return 'starting';
    case 'disconnected':
      return 'disconnected';
    case 'disabled':
    case 'stopped':
      return 'disabled';
    default:
      return 'idle';
  }
}
