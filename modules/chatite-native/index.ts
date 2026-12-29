// File: modules/chatite-native/index.ts
import { EventSubscription, requireOptionalNativeModule } from 'expo-modules-core';

export interface NativeCapabilities {
  wifiDirect: boolean;
  bluetooth: boolean;
  ble: boolean;
  telephony: boolean;
  smsPermissions: boolean;
  nfcSupported: boolean;
  nfcEnabled: boolean;
  uwbSupported: boolean;
  uwbPermission: boolean;
  gpsSupported: boolean;
  locationPermission: boolean;
  serviceRunning: boolean;
}

export interface NativeLocationFix {
  lat: number;
  lon: number;
  accuracyMeters: number;
  altitudeMeters: number;
  timestamp: number;
  provider: string;
}

export interface NativeNfcCardEvent {
  cardJson: string;
}

export interface NativeUwbRangingEvent {
  peerUsername: string;
  distanceMeters: number;
  azimuthDeg: number | null;
  elevationDeg: number | null;
}

export interface NativeSpooledSms {
  phoneNumber: string;
  payload: string;
  receivedAt: number;
}

export type NativeTransportName = 'wifi_direct' | 'bluetooth' | 'sms';

export interface NativePeerDiscoveredEvent {
  transport: NativeTransportName;
  peerId: string;
  username: string;
  address: string;
}

export interface NativePeerConnectedEvent {
  transport: NativeTransportName;
  peerId: string;
  address: string;
}

export interface NativePeerDisconnectedEvent {
  transport: NativeTransportName;
  peerId: string;
}

export interface NativePacketReceivedEvent {
  transport: NativeTransportName;
  fromPeer: string;
  envelopeJson: string;
}

export interface NativeTransportStateEvent {
  transport: NativeTransportName;
  state: string;
}

export interface NativeTransportErrorEvent {
  transport: NativeTransportName;
  message: string;
}

export interface ChatiteNativeInterface {
  getCapabilities(): NativeCapabilities;
  startService(): Promise<boolean>;
  stopService(): Promise<boolean>;
  startWifiDirectDiscovery(
    username: string,
    pubKeyShort: string,
    keyBundleJson: string | null
  ): Promise<boolean>;
  stopWifiDirectDiscovery(): Promise<boolean>;
  connectWifiDirectPeer(deviceAddress: string): Promise<boolean>;
  sendWifiDirectPacket(peerId: string, envelopeJson: string): Promise<boolean>;
  startBluetoothDiscovery(
    username: string,
    keyBundleJson: string | null
  ): Promise<boolean>;
  stopBluetoothDiscovery(): Promise<boolean>;
  connectBluetoothPeer(macAddress: string): Promise<boolean>;
  sendBluetoothPacket(peerId: string, envelopeJson: string): Promise<boolean>;
  sendSmsPacket(phoneNumber: string, payloadText: string): Promise<boolean>;
  drainPendingSmsInbox(): Promise<NativeSpooledSms[]>;
  startNfcPairing(localCardJson: string): Promise<boolean>;
  stopNfcPairing(): Promise<boolean>;
  getCurrentLocation(): Promise<NativeLocationFix | null>;
  startUwbRanging(peerUsername: string): Promise<boolean>;
  stopUwbRanging(peerUsername: string): Promise<boolean>;
  getConnectedPeers(): { wifi_direct: string[]; bluetooth: string[] };
  addListener(eventName: 'onPeerDiscovered', listener: (e: NativePeerDiscoveredEvent) => void): EventSubscription;
  addListener(eventName: 'onPeerConnected', listener: (e: NativePeerConnectedEvent) => void): EventSubscription;
  addListener(eventName: 'onPeerDisconnected', listener: (e: NativePeerDisconnectedEvent) => void): EventSubscription;
  addListener(eventName: 'onPacketReceived', listener: (e: NativePacketReceivedEvent) => void): EventSubscription;
  addListener(eventName: 'onTransportStateChanged', listener: (e: NativeTransportStateEvent) => void): EventSubscription;
  addListener(eventName: 'onTransportError', listener: (e: NativeTransportErrorEvent) => void): EventSubscription;
  addListener(eventName: 'onNfcCardReceived', listener: (e: NativeNfcCardEvent) => void): EventSubscription;
  addListener(eventName: 'onUwbRangingUpdate', listener: (e: NativeUwbRangingEvent) => void): EventSubscription;
}

let cachedModule: ChatiteNativeInterface | null | undefined;

export function getChatiteNativeModule(): ChatiteNativeInterface | null {
  if (cachedModule !== undefined) return cachedModule;
  try {
    cachedModule = requireOptionalNativeModule<ChatiteNativeInterface>('ChatiteNative');
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}

export default getChatiteNativeModule();
