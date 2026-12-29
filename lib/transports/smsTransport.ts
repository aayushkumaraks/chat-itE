// File: lib/transports/smsTransport.ts
import type { EventSubscription } from 'expo-modules-core';
import {
  getChatiteNativeModule,
  type ChatiteNativeInterface,
  type NativeSpooledSms,
} from '../../modules/chatite-native';
import type { ChatDatabase } from '../db';
import type { IdentityKeyBundle, WireEnvelope } from '../protocol';
import { decodeSmsEnvelope, encodeSmsEnvelope, isChatiteSms } from '../smsCodec';
import type {
  TransportAdapter,
  TransportCallbacks,
  TransportState,
  TransportStatus,
} from './types';

export interface SmsNativeBridge {
  isTelephonySupported(): boolean;
  hasSmsPermissions(): boolean;
  sendSmsPacket(phoneNumber: string, payloadText: string): Promise<boolean>;
  drainPendingSmsInbox(): Promise<NativeSpooledSms[]>;
  addListener?: ChatiteNativeInterface['addListener'];
}

function createDefaultNativeBridge(): SmsNativeBridge | null {
  const mod = getChatiteNativeModule();
  if (!mod) return null;
  return {
    isTelephonySupported: () => {
      try {
        return Boolean(mod.getCapabilities().telephony);
      } catch {
        return false;
      }
    },
    hasSmsPermissions: () => {
      try {
        return Boolean(mod.getCapabilities().smsPermissions);
      } catch {
        return false;
      }
    },
    sendSmsPacket: (phoneNumber, payloadText) => mod.sendSmsPacket(phoneNumber, payloadText),
    drainPendingSmsInbox: () => mod.drainPendingSmsInbox(),
    addListener: mod.addListener.bind(mod),
  };
}

/**
 * Encrypted cellular SMS fallback transport (F-Droid build, zero Play Services).
 * - Encodes E2EE text `msg` and signed `ack` envelopes as compact GSM-7 `CE1:` strings.
 * - Ignores media/key_bundle envelopes (too large for SMS).
 * - Drains background-spooled encrypted SMS received while the app was closed.
 */
export class SmsTransport implements TransportAdapter {
  readonly name = 'sms' as const;
  private readonly db: ChatDatabase;
  private readonly bridgeOverride?: SmsNativeBridge | null;
  private callbacks: TransportCallbacks = {};
  private subscriptions: EventSubscription[] = [];
  private phoneByUser = new Map<string, string>();
  private localUsername = '';
  private enabled = false;
  private state: TransportState = 'idle';
  private lastError: string | null = null;

  constructor(db: ChatDatabase, options?: { nativeBridge?: SmsNativeBridge | null }) {
    this.db = db;
    this.bridgeOverride = options?.nativeBridge;
  }

  private getBridge(): SmsNativeBridge | null {
    return this.bridgeOverride !== undefined ? this.bridgeOverride : createDefaultNativeBridge();
  }

  get isSupported(): boolean {
    const bridge = this.getBridge();
    if (!bridge) return false;
    return bridge.isTelephonySupported();
  }

  setCallbacks(callbacks: TransportCallbacks): void {
    this.callbacks = callbacks;
  }

  async refreshContacts(): Promise<void> {
    const contacts = await this.db.listContacts();
    const next = new Map<string, string>();
    for (const c of contacts) {
      if (c.phoneNumber) {
        next.set(c.username.toLowerCase(), c.phoneNumber);
      }
    }
    this.phoneByUser = next;
  }

  async start(identity: IdentityKeyBundle): Promise<void> {
    this.localUsername = identity.username.toLowerCase();
    this.enabled = true;
    this.lastError = null;
    await this.refreshContacts();

    const bridge = this.getBridge();
    if (!bridge) {
      this.state = 'disabled';
      this.lastError = 'Native SMS module unavailable (Android F-Droid build required)';
      this.callbacks.onStateChanged?.(this.name, this.state);
      return;
    }

    if (!bridge.isTelephonySupported()) {
      this.state = 'disabled';
      this.lastError = 'Device does not support cellular SMS';
      this.callbacks.onStateChanged?.(this.name, this.state);
      return;
    }

    this.bindListeners(bridge);
    this.state = bridge.hasSmsPermissions() ? 'connected' : 'disabled';
    if (!bridge.hasSmsPermissions()) {
      this.lastError = 'Grant SEND_SMS / RECEIVE_SMS permissions in Settings';
    }
    this.callbacks.onStateChanged?.(this.name, this.state);

    // Recover any encrypted SMS spooled while the app was closed/killed
    await this.drainInbox();
  }

  async stop(): Promise<void> {
    this.enabled = false;
    this.unbindListeners();
    this.state = 'idle';
    this.callbacks.onStateChanged?.(this.name, this.state);
  }

  async drainInbox(): Promise<number> {
    const bridge = this.getBridge();
    if (!bridge || !this.localUsername) return 0;

    let count = 0;
    try {
      const spooled = await bridge.drainPendingSmsInbox();
      for (const item of spooled) {
        const handled = this.handleRawIncomingSms(item.phoneNumber, item.payload);
        if (handled) count += 1;
      }
    } catch (err) {
      this.lastError = `Failed to drain SMS inbox: ${String(err)}`;
      this.callbacks.onError?.(this.name, this.lastError);
    }
    return count;
  }

  isPeerReachable(peerUsername: string): boolean {
    if (!this.enabled || !this.isSupported) return false;
    return this.phoneByUser.has(peerUsername.toLowerCase());
  }

  async sendEnvelope(recipientUsername: string, envelope: WireEnvelope): Promise<boolean> {
    if (!this.enabled) return false;
    const isTextOrLocMsg =
      envelope.type === 'msg' && ((envelope.kind ?? 'text') === 'text' || envelope.kind === 'location');
    const isAck = envelope.type === 'ack';
    if (!isTextOrLocMsg && !isAck) {
      return false;
    }

    const bridge = this.getBridge();
    if (!bridge || !bridge.isTelephonySupported()) {
      return false;
    }

    const target = recipientUsername.toLowerCase();
    let phoneNumber = this.phoneByUser.get(target) ?? null;
    if (!phoneNumber) {
      const rec = await this.db.getContact(target);
      phoneNumber = rec?.phoneNumber ?? null;
      if (phoneNumber) {
        this.phoneByUser.set(target, phoneNumber);
      }
    }
    if (!phoneNumber) {
      return false;
    }

    let compactPayload: string;
    try {
      compactPayload = encodeSmsEnvelope(envelope);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.callbacks.onError?.(this.name, this.lastError);
      return false;
    }

    return bridge.sendSmsPacket(phoneNumber, compactPayload);
  }

  handleRawIncomingSms(phoneNumber: string, rawText: string): boolean {
    if (!isChatiteSms(rawText) || !this.localUsername) {
      return false;
    }
    try {
      const envelope = decodeSmsEnvelope(rawText, this.localUsername);
      this.callbacks.onEnvelopeReceived?.(this.name, envelope, phoneNumber);
      return true;
    } catch (err) {
      this.lastError = `Malformed incoming encrypted SMS: ${String(err)}`;
      this.callbacks.onError?.(this.name, this.lastError);
      return false;
    }
  }

  getStatus(): TransportStatus {
    return {
      name: this.name,
      supported: this.isSupported,
      enabled: this.enabled,
      state: this.state,
      connectedPeers: Array.from(this.phoneByUser.keys()),
      lastError: this.lastError,
    };
  }

  private bindListeners(bridge: SmsNativeBridge): void {
    if (!bridge.addListener || this.subscriptions.length > 0) return;

    this.subscriptions.push(
      bridge.addListener('onPacketReceived', (event) => {
        if (event.transport !== 'sms') return;
        this.handleRawIncomingSms(event.fromPeer, event.envelopeJson);
      }),
      bridge.addListener('onTransportStateChanged', (event) => {
        if (event.transport !== 'sms') return;
        if (event.state === 'ready' || event.state === 'sent') {
          this.state = 'connected';
          this.callbacks.onStateChanged?.('sms', this.state);
        }
      }),
      bridge.addListener('onTransportError', (event) => {
        if (event.transport !== 'sms') return;
        this.lastError = event.message;
        this.callbacks.onError?.('sms', event.message);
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
