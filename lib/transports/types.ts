// File: lib/transports/types.ts
import type { IdentityKeyBundle, TransportKind, WireEnvelope } from '../protocol';

export interface DiscoveredPeer {
  transport: TransportKind;
  peerId: string;
  username: string;
  address: string;
  discoveredAt: number;
}

export type TransportState =
  | 'idle'
  | 'starting'
  | 'connected'
  | 'discovering'
  | 'advertising'
  | 'disconnected'
  | 'disabled'
  | 'error';

export interface TransportStatus {
  name: TransportKind;
  supported: boolean;
  enabled: boolean;
  state: TransportState;
  connectedPeers: string[];
  lastError: string | null;
}

export interface TransportCallbacks {
  onPeerDiscovered?: (peer: DiscoveredPeer) => void;
  onPeerConnected?: (transport: TransportKind, peerId: string, address?: string) => void;
  onPeerDisconnected?: (transport: TransportKind, peerId: string) => void;
  onEnvelopeReceived?: (transport: TransportKind, envelope: WireEnvelope, fromPeer?: string) => void;
  onStateChanged?: (transport: TransportKind, state: TransportState) => void;
  onError?: (transport: TransportKind, message: string) => void;
}

export interface TransportAdapter {
  readonly name: TransportKind;
  readonly isSupported: boolean;
  start(identity: IdentityKeyBundle, keyBundleEnvelope?: WireEnvelope): Promise<void>;
  stop(): Promise<void>;
  connectPeer?(address: string): Promise<void>;
  isPeerReachable(peerUsername: string): boolean;
  sendEnvelope(recipientUsername: string, envelope: WireEnvelope): Promise<boolean>;
  getStatus(): TransportStatus;
  setCallbacks(callbacks: TransportCallbacks): void;
}
