// File: lib/transports/internetTransport.ts
import type { IdentityKeyBundle, WireEnvelope } from '../protocol';
import { isWireEnvelope } from '../protocol';
import type {
  TransportAdapter,
  TransportCallbacks,
  TransportState,
  TransportStatus,
} from './types';

export interface LookupResult {
  username: string;
  found: boolean;
  online: boolean;
  keyBundle: IdentityKeyBundle | null;
}

export interface InternetTransportOptions {
  serverUrl: string;
  /** Optional custom WebSocket factory (useful for Node/Jest testing). */
  webSocketFactory?: (url: string) => WebSocket;
  enableWebRtc?: boolean;
  iceServers?: Array<{ urls: string | string[] }>;
}

const DEFAULT_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const KEEPALIVE_MS = 25000;

interface PendingLookup {
  resolve: (result: LookupResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WebRtcPeerEntry {
  pc: any;
  channel: any;
  open: boolean;
}

function tryLoadWebRtc(): {
  RTCPeerConnection: any;
  RTCSessionDescription: any;
  RTCIceCandidate: any;
} | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const webrtc = require('react-native-webrtc');
    if (webrtc && webrtc.RTCPeerConnection) {
      return webrtc;
    }
  } catch {
    // Running in Node/Jest/web without native WebRTC
  }
  return null;
}

/**
 * Internet transport combining:
 * - Resilient WebSocket signaling (queued outbound, exponential backoff, keepalive).
 * - Optional direct WebRTC DataChannel P2P with deterministic initiator tie-breaking.
 * - Automatic opaque E2EE relay fallback over WebSocket (including offline server buffering).
 */
export class InternetTransport implements TransportAdapter {
  readonly name = 'internet' as const;
  readonly isSupported = true;

  private serverUrl: string;
  private readonly wsFactory: (url: string) => WebSocket;
  private readonly enableWebRtc: boolean;
  private readonly iceServers: Array<{ urls: string | string[] }>;

  private callbacks: TransportCallbacks = {};
  private identity: IdentityKeyBundle | null = null;
  private socket: WebSocket | null = null;
  private state: TransportState = 'idle';
  private enabled = false;
  private shouldReconnect = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private lastError: string | null = null;

  private sendQueue: string[] = [];
  private pendingLookups = new Map<string, PendingLookup>();
  private webrtcPeers = new Map<string, WebRtcPeerEntry>();
  private lookupSeq = 0;

  constructor(options: InternetTransportOptions) {
    this.serverUrl = options.serverUrl;
    this.wsFactory = options.webSocketFactory ?? ((url) => new WebSocket(url));
    this.enableWebRtc = options.enableWebRtc ?? true;
    this.iceServers = options.iceServers ?? DEFAULT_ICE_SERVERS;
  }

  setCallbacks(callbacks: TransportCallbacks): void {
    this.callbacks = callbacks;
  }

  getServerUrl(): string {
    return this.serverUrl;
  }

  async setServerUrl(newUrl: string): Promise<void> {
    const clean = newUrl.trim();
    if (!clean || clean === this.serverUrl) return;
    this.serverUrl = clean;
    if (this.enabled && this.identity) {
      await this.stop();
      await this.start(this.identity);
    }
  }

  async start(identity: IdentityKeyBundle): Promise<void> {
    this.identity = identity;
    this.enabled = true;
    this.shouldReconnect = true;
    this.reconnectAttempt = 0;
    this.connect();
  }

  async stop(): Promise<void> {
    this.enabled = false;
    this.shouldReconnect = false;
    this.clearTimers();

    for (const [, pending] of this.pendingLookups) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Internet transport stopped'));
    }
    this.pendingLookups.clear();

    for (const [, entry] of this.webrtcPeers) {
      try {
        entry.channel?.close();
        entry.pc?.close();
      } catch {
        // ignore
      }
    }
    this.webrtcPeers.clear();

    if (this.socket) {
      const s = this.socket;
      this.socket = null;
      try {
        s.close();
      } catch {
        // ignore
      }
    }

    this.state = 'idle';
    this.callbacks.onStateChanged?.(this.name, this.state);
  }

  isPeerReachable(_peerUsername: string): boolean {
    return this.isSocketOpen() || this.hasOpenWebRtcPeer(_peerUsername);
  }

  async sendEnvelope(recipientUsername: string, envelope: WireEnvelope): Promise<boolean> {
    const to = recipientUsername.toLowerCase();

    // Prefer direct WebRTC DataChannel if open
    const peer = this.webrtcPeers.get(to);
    if (peer && peer.open && peer.channel?.readyState === 'open') {
      try {
        peer.channel.send(JSON.stringify(envelope));
        return true;
      } catch {
        // Fall through to WebSocket relay
      }
    }

    if (!this.isSocketOpen()) {
      return false;
    }

    // Attempt WebRTC setup in the background for subsequent direct messages
    if (this.enableWebRtc && this.identity && !this.webrtcPeers.has(to)) {
      void this.ensureWebRtcPeer(to, this.identity.username < to);
    }

    this.sendRaw({
      type: 'relay',
      to,
      envelope,
    });
    return true;
  }

  async lookupContact(username: string, timeoutMs = 5000): Promise<LookupResult> {
    const target = username.trim().toLowerCase();
    if (!target) {
      throw new Error('Username required');
    }
    if (!this.isSocketOpen()) {
      throw new Error('Not connected to signaling server');
    }

    const requestId = `lk_${++this.lookupSeq}_${Date.now()}`;
    return new Promise<LookupResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingLookups.delete(requestId);
        reject(new Error('Contact lookup timed out'));
      }, timeoutMs);

      this.pendingLookups.set(requestId, { resolve, reject, timer });
      this.sendRaw({
        type: 'lookup',
        username: target,
        requestId,
      });
    });
  }

  getStatus(): TransportStatus {
    const peers = new Set<string>();
    for (const [name, entry] of this.webrtcPeers) {
      if (entry.open) peers.add(name);
    }
    return {
      name: this.name,
      supported: true,
      enabled: this.enabled,
      state: this.state,
      connectedPeers: Array.from(peers),
      lastError: this.lastError,
    };
  }

  private isSocketOpen(): boolean {
    return this.socket !== null && this.socket.readyState === 1; // WebSocket.OPEN
  }

  private hasOpenWebRtcPeer(username: string): boolean {
    const entry = this.webrtcPeers.get(username.toLowerCase());
    return Boolean(entry?.open);
  }

  private connect(): void {
    this.clearTimers();
    if (!this.shouldReconnect || !this.identity) return;

    this.state = 'starting';
    this.callbacks.onStateChanged?.(this.name, this.state);

    let ws: WebSocket;
    try {
      ws = this.wsFactory(this.serverUrl);
    } catch (err) {
      this.lastError = String(err);
      this.scheduleReconnect();
      return;
    }

    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws || !this.identity) return;
      this.reconnectAttempt = 0;
      this.lastError = null;
      this.state = 'connected';
      this.callbacks.onStateChanged?.(this.name, this.state);

      this.sendRaw({
        type: 'register',
        username: this.identity.username,
        keyBundle: this.identity,
      });

      this.flushSendQueue();
      this.startKeepalive();

      // Signal router that internet transport is back online
      this.callbacks.onPeerConnected?.('internet', '__server__');
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) return;
      this.handleServerMessage(typeof event.data === 'string' ? event.data : String(event.data));
    };

    ws.onerror = () => {
      if (this.socket !== ws) return;
      this.lastError = `WebSocket connection error (${this.serverUrl})`;
      this.callbacks.onError?.(this.name, this.lastError);
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.clearTimers();
      this.state = 'disconnected';
      this.callbacks.onStateChanged?.(this.name, this.state);
      this.callbacks.onPeerDisconnected?.('internet', '__server__');
      this.scheduleReconnect();
    };
  }

  private handleServerMessage(raw: string): void {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'relay': {
        if (isWireEnvelope(msg.envelope)) {
          this.callbacks.onEnvelopeReceived?.('internet', msg.envelope, msg.from);
        }
        break;
      }

      case 'lookup_result': {
        const pending = this.pendingLookups.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingLookups.delete(msg.requestId);
          pending.resolve({
            username: msg.username,
            found: Boolean(msg.found),
            online: Boolean(msg.online),
            keyBundle: msg.keyBundle ?? null,
          });
        }
        break;
      }

      case 'signal': {
        if (this.enableWebRtc && typeof msg.from === 'string' && msg.payload) {
          void this.handleWebRtcSignal(msg.from.toLowerCase(), msg.payload);
        }
        break;
      }

      case 'error': {
        this.lastError = String(msg.message ?? 'Server error');
        this.callbacks.onError?.(this.name, this.lastError);
        break;
      }

      default:
        break;
    }
  }

  private async ensureWebRtcPeer(remoteUser: string, isInitiator: boolean): Promise<WebRtcPeerEntry | null> {
    const existing = this.webrtcPeers.get(remoteUser);
    if (existing) return existing;

    const webrtc = tryLoadWebRtc();
    if (!webrtc) return null;

    const pc = new webrtc.RTCPeerConnection({ iceServers: this.iceServers });
    const entry: WebRtcPeerEntry = { pc, channel: null, open: false };
    this.webrtcPeers.set(remoteUser, entry);

    const bindChannel = (channel: any) => {
      entry.channel = channel;
      channel.onopen = () => {
        entry.open = true;
        this.callbacks.onPeerConnected?.('internet', remoteUser);
      };
      channel.onclose = () => {
        entry.open = false;
        this.webrtcPeers.delete(remoteUser);
        this.callbacks.onPeerDisconnected?.('internet', remoteUser);
      };
      channel.onmessage = (e: any) => {
        try {
          const parsed = JSON.parse(e.data);
          if (isWireEnvelope(parsed)) {
            this.callbacks.onEnvelopeReceived?.('internet', parsed, remoteUser);
          }
        } catch {
          // ignore invalid frame
        }
      };
    };

    pc.ondatachannel = (event: any) => {
      if (event?.channel) bindChannel(event.channel);
    };

    pc.onicecandidate = (event: any) => {
      if (event?.candidate) {
        this.sendRaw({
          type: 'signal',
          to: remoteUser,
          payload: { type: 'ice', candidate: event.candidate },
        });
      }
    };

    if (isInitiator) {
      const channel = pc.createDataChannel('chatite');
      bindChannel(channel);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.sendRaw({
        type: 'signal',
        to: remoteUser,
        payload: { type: 'offer', offer },
      });
    }

    return entry;
  }

  private async handleWebRtcSignal(from: string, payload: Record<string, any>): Promise<void> {
    const webrtc = tryLoadWebRtc();
    if (!webrtc) return;

    try {
      const entry = await this.ensureWebRtcPeer(from, false);
      if (!entry) return;

      if (payload.type === 'offer' && payload.offer) {
        await entry.pc.setRemoteDescription(new webrtc.RTCSessionDescription(payload.offer));
        const answer = await entry.pc.createAnswer();
        await entry.pc.setLocalDescription(answer);
        this.sendRaw({
          type: 'signal',
          to: from,
          payload: { type: 'answer', answer },
        });
      } else if (payload.type === 'answer' && payload.answer) {
        await entry.pc.setRemoteDescription(new webrtc.RTCSessionDescription(payload.answer));
      } else if (payload.type === 'ice' && payload.candidate) {
        await entry.pc.addIceCandidate(new webrtc.RTCIceCandidate(payload.candidate));
      }
    } catch (err) {
      this.lastError = `WebRTC signal error: ${String(err)}`;
    }
  }

  private sendRaw(data: unknown): void {
    const serialized = JSON.stringify(data);
    if (this.isSocketOpen() && this.socket) {
      this.socket.send(serialized);
    } else {
      this.sendQueue.push(serialized);
    }
  }

  private flushSendQueue(): void {
    while (this.sendQueue.length > 0 && this.isSocketOpen() && this.socket) {
      const next = this.sendQueue.shift()!;
      this.socket.send(next);
    }
  }

  private startKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = setInterval(() => {
      if (this.isSocketOpen() && this.socket) {
        this.socket.send(JSON.stringify({ type: 'ping' }));
      }
    }, KEEPALIVE_MS);
  }

  private scheduleReconnect(): void {
    if (!this.shouldReconnect || this.reconnectTimer) return;
    const delay = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempt)
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }
}
