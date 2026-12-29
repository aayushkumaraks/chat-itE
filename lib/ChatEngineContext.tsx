// File: lib/ChatEngineContext.tsx
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as FileSystem from 'expo-file-system';
import {
  base64ToBytes,
  bytesToBase64,
  clearLocalIdentityKeys,
  generateIdentity,
  loadLocalIdentityKeys,
  type LocalIdentity,
  saveLocalIdentityKeys,
  toPublicKeyBundle,
} from './crypto';
import {
  ChatDatabase,
  type ContactRecord,
  type MessageRecord,
  type ThreadPreview,
} from './db';
import type { IdentityKeyBundle, LocationPayload, TransportKind } from './protocol';
import {
  createSignedPairingCard,
  serializePairingCard,
  verifyPairingCard,
} from './pairing';
import {
  requestLocationAndUwbPermissions,
  requestOfflineTransportPermissions,
  requestSmsPermissions as requestAndroidSmsPermissions,
} from './permissions';
import { SpatialRadarTracker, type SpatialPeerSample } from './spatialRadar';
import {
  getChatiteNativeModule,
  type NativeCapabilities,
  type NativeLocationFix,
} from '../modules/chatite-native';
import type { MeshStats } from './meshRelay';
import { BluetoothTransport } from './transports/bluetoothTransport';
import { InternetTransport, type LookupResult } from './transports/internetTransport';
import { TransportRouter } from './transports/router';
import { SmsTransport } from './transports/smsTransport';
import type { DiscoveredPeer, TransportStatus } from './transports/types';
import { WifiDirectTransport } from './transports/wifiDirectTransport';

const DEFAULT_SIGNALING_URL = 'ws://10.0.2.2:9000'; // Android emulator localhost; editable in Settings
const SETTING_SIGNALING_URL = 'signaling_url';
const SETTING_ENABLED_PREFIX = 'transport_enabled_';
const SETTING_SMS_AUTO_FALLBACK = 'sms_auto_fallback';
const SETTING_MESH_RELAY_ENABLED = 'mesh_relay_enabled';
const SETTING_MESH_GATEWAY_ENABLED = 'mesh_gateway_enabled';

export interface ChatEngineContextValue {
  ready: boolean;
  identity: LocalIdentity | null;
  db: ChatDatabase;
  router: TransportRouter | null;
  contacts: ContactRecord[];
  threads: ThreadPreview[];
  discoveredPeers: DiscoveredPeer[];
  transportStatuses: TransportStatus[];
  capabilities: NativeCapabilities | null;
  spatialPeers: SpatialPeerSample[];
  pointToSendTarget: SpatialPeerSample | null;
  nfcPairingActive: boolean;
  lastLocation: NativeLocationFix | null;
  signalingUrl: string;
  smsAutoFallback: boolean;
  meshRelayEnabled: boolean;
  meshGatewayEnabled: boolean;
  meshStats: MeshStats;
  lastError: string | null;
  messageVersion: number;
  createAccount: (username: string) => Promise<LocalIdentity>;
  logout: () => Promise<void>;
  refreshContactsAndThreads: () => Promise<void>;
  sendText: (contactUsername: string, text: string) => Promise<MessageRecord>;
  sendTextViaSms: (contactUsername: string, text: string) => Promise<MessageRecord>;
  sendQueuedMessageViaSms: (messageId: string) => Promise<boolean>;
  sendLocation: (contactUsername: string, sos?: boolean, label?: string) => Promise<MessageRecord>;
  sendImage: (contactUsername: string, uri: string, fileName: string, mimeType: string) => Promise<MessageRecord>;
  addContactFromCard: (json: string) => Promise<ContactRecord>;
  importVerifiedPairingCard: (cardJson: string) => Promise<ContactRecord>;
  startNfcPairing: () => Promise<boolean>;
  stopNfcPairing: () => Promise<void>;
  refreshCurrentLocation: () => Promise<NativeLocationFix | null>;
  lookupAndAddContact: (username: string) => Promise<{ contact: ContactRecord | null; online: boolean; error?: string }>;
  updateContactPhone: (username: string, phoneNumber: string | null) => Promise<void>;
  verifyContact: (username: string, verified: boolean) => Promise<void>;
  connectDiscoveredPeer: (peer: DiscoveredPeer) => Promise<void>;
  setTransportEnabled: (kind: TransportKind, enabled: boolean) => Promise<void>;
  setSmsAutoFallback: (enabled: boolean) => Promise<void>;
  setMeshRelayEnabled: (enabled: boolean) => Promise<void>;
  setMeshGatewayEnabled: (enabled: boolean) => Promise<void>;
  updateSignalingUrl: (url: string) => Promise<void>;
  requestPermissions: () => Promise<boolean>;
  requestSmsPermissions: () => Promise<boolean>;
  requestLocationPermissions: () => Promise<boolean>;
  exportMyContactCard: () => string;
  exportSignedPairingCard: () => string;
  lookupContactRemote: (username: string) => Promise<LookupResult>;
  getMediaLocalUri: (mediaId: string) => Promise<string | null>;
}

const ChatEngineContext = createContext<ChatEngineContextValue | null>(null);

export const ChatEngineProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const dbRef = useRef<ChatDatabase>(new ChatDatabase());
  const routerRef = useRef<TransportRouter | null>(null);
  const internetRef = useRef<InternetTransport | null>(null);
  const smsRef = useRef<SmsTransport | null>(null);
  const radarRef = useRef<SpatialRadarTracker>(new SpatialRadarTracker());
  const lastLocationRef = useRef<NativeLocationFix | null>(null);

  const [ready, setReady] = useState(false);
  const [identity, setIdentity] = useState<LocalIdentity | null>(null);
  const [contacts, setContacts] = useState<ContactRecord[]>([]);
  const [threads, setThreads] = useState<ThreadPreview[]>([]);
  const [discoveredPeers, setDiscoveredPeers] = useState<DiscoveredPeer[]>([]);
  const [transportStatuses, setTransportStatuses] = useState<TransportStatus[]>([]);
  const [capabilities, setCapabilities] = useState<NativeCapabilities | null>(null);
  const [spatialPeers, setSpatialPeers] = useState<SpatialPeerSample[]>([]);
  const [pointToSendTarget, setPointToSendTarget] = useState<SpatialPeerSample | null>(null);
  const [nfcPairingActive, setNfcPairingActive] = useState(false);
  const [lastLocation, setLastLocation] = useState<NativeLocationFix | null>(null);
  const [signalingUrl, setSignalingUrl] = useState(DEFAULT_SIGNALING_URL);
  const [smsAutoFallback, setSmsAutoFallbackState] = useState(false);
  const [meshRelayEnabled, setMeshRelayEnabledState] = useState(true);
  const [meshGatewayEnabled, setMeshGatewayEnabledState] = useState(true);
  const [meshStats, setMeshStats] = useState<MeshStats>({
    cachedBundles: 0,
    relayedCount: 0,
    bridgedToInternetCount: 0,
  });
  const [lastError, setLastError] = useState<string | null>(null);
  const [messageVersion, setMessageVersion] = useState(0);

  const syncRadarState = useCallback(() => {
    const tracker = radarRef.current;
    setSpatialPeers(tracker.getActivePeers());
    setPointToSendTarget(tracker.getPointToSendTarget());
  }, []);

  const refreshCapabilities = useCallback(() => {
    const mod = getChatiteNativeModule();
    if (!mod) {
      setCapabilities(null);
      return;
    }
    try {
      setCapabilities(mod.getCapabilities());
    } catch {
      setCapabilities(null);
    }
  }, []);

  const refreshContactsAndThreads = useCallback(async () => {
    const db = dbRef.current;
    const [nextContacts, nextThreads] = await Promise.all([
      db.listContacts(),
      db.getThreadPreviews(),
    ]);
    await smsRef.current?.refreshContacts();
    setContacts(nextContacts);
    setThreads(nextThreads);
  }, []);

  const bootstrapRouter = useCallback(
    async (localIdentity: LocalIdentity) => {
      const db = dbRef.current;

      // Tear down any existing router
      if (routerRef.current) {
        await routerRef.current.stopAll();
        routerRef.current = null;
      }

      const savedUrl = await db.getSetting(SETTING_SIGNALING_URL, DEFAULT_SIGNALING_URL);
      setSignalingUrl(savedUrl);

      const wifiEnabled = (await db.getSetting(`${SETTING_ENABLED_PREFIX}wifi_direct`, 'true')) === 'true';
      const netEnabled = (await db.getSetting(`${SETTING_ENABLED_PREFIX}internet`, 'true')) === 'true';
      const btEnabled = (await db.getSetting(`${SETTING_ENABLED_PREFIX}bluetooth`, 'true')) === 'true';
      const smsEnabled = (await db.getSetting(`${SETTING_ENABLED_PREFIX}sms`, 'true')) === 'true';
      const autoFallback = (await db.getSetting(SETTING_SMS_AUTO_FALLBACK, 'false')) === 'true';
      const relayEnabled = (await db.getSetting(SETTING_MESH_RELAY_ENABLED, 'true')) === 'true';
      const gatewayEnabled = (await db.getSetting(SETTING_MESH_GATEWAY_ENABLED, 'true')) === 'true';
      setSmsAutoFallbackState(autoFallback);
      setMeshRelayEnabledState(relayEnabled);
      setMeshGatewayEnabledState(gatewayEnabled);

      const router = new TransportRouter(db, localIdentity, {
        smsAutoFallback: autoFallback,
        meshRelayEnabled: relayEnabled,
        meshGatewayEnabled: gatewayEnabled,
        events: {
          onMeshStatsChanged: (stats) => {
            setMeshStats(stats);
          },
          onMessage: () => {
            setMessageVersion((v) => v + 1);
            void refreshContactsAndThreads();
          },
          onMessageStatusChanged: () => {
            setMessageVersion((v) => v + 1);
            void refreshContactsAndThreads();
          },
          onPeerDiscovered: () => {
            setDiscoveredPeers(router.getDiscoveredPeers());
          },
          onPeerConnected: () => {
            setTransportStatuses(router.getStatuses());
            void refreshContactsAndThreads();
          },
          onPeerDisconnected: () => {
            setTransportStatuses(router.getStatuses());
          },
          onContactsChanged: () => {
            void refreshContactsAndThreads();
          },
          onTransportStatusChanged: (statuses) => {
            setTransportStatuses(statuses);
          },
          onMediaCompleted: async (mediaId, _msgId, bytes, mimeType) => {
            try {
              const mediaDir = `${FileSystem.documentDirectory}media/`;
              await FileSystem.makeDirectoryAsync(mediaDir, { intermediates: true });
              const ext = mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
              const targetUri = `${mediaDir}${mediaId}.${ext}`;
              await FileSystem.writeAsStringAsync(targetUri, bytesToBase64(bytes), {
                encoding: FileSystem.EncodingType.Base64,
              });
              const transfer = await db.getMediaTransfer(mediaId);
              await db.updateMediaProgress(
                mediaId,
                transfer?.totalChunks ?? 1,
                'completed',
                targetUri
              );
              setMessageVersion((v) => v + 1);
            } catch (err) {
              setLastError(`Failed to save received media: ${String(err)}`);
            }
          },
          onLocationReceived: (fromUsername, location) => {
            const local = lastLocationRef.current;
            if (local) {
              radarRef.current.updateFromGps(
                { lat: local.lat, lon: local.lon },
                fromUsername,
                location
              );
              syncRadarState();
            }
          },
          onError: (transport, message) => {
            setLastError(`[${transport}] ${message}`);
          },
        },
      });

      const wifiDirect = new WifiDirectTransport();
      const internet = new InternetTransport({ serverUrl: savedUrl });
      const bluetooth = new BluetoothTransport();
      const sms = new SmsTransport(db);

      internetRef.current = internet;
      smsRef.current = sms;
      router.registerTransport(wifiDirect, wifiEnabled);
      router.registerTransport(internet, netEnabled);
      router.registerTransport(bluetooth, btEnabled);
      router.registerTransport(sms, smsEnabled);

      routerRef.current = router;
      await router.startAll();
      setTransportStatuses(router.getStatuses());
      setMeshStats(await router.getMeshStats());
      refreshCapabilities();
    },
    [refreshCapabilities, refreshContactsAndThreads, syncRadarState]
  );

  useEffect(() => {
    let mounted = true;
    const init = async () => {
      try {
        const db = dbRef.current;
        await db.init();
        const storedKeys = await loadLocalIdentityKeys();
        if (storedKeys && mounted) {
          setIdentity(storedKeys);
          await db.saveIdentity(toPublicKeyBundle(storedKeys));
          await refreshContactsAndThreads();
          await bootstrapRouter(storedKeys);
        }
      } catch (err) {
        if (mounted) {
          setLastError(`Startup error: ${String(err)}`);
        }
      } finally {
        if (mounted) {
          setReady(true);
        }
      }
    };
    void init();

    const mod = getChatiteNativeModule();
    const subs: Array<{ remove: () => void }> = [];
    if (mod) {
      subs.push(
        mod.addListener('onNfcCardReceived', (event) => {
          void (async () => {
            try {
              const card = verifyPairingCard(event.cardJson);
              await dbRef.current.upsertContact({
                username: card.username,
                ed25519Pub: card.ed25519Pub,
                x25519Pub: card.x25519Pub,
                verified: true,
                phoneNumber: card.phoneNumber,
                btAddress: card.btAddress,
                wifiDirectAddress: card.wifiDirectAddress,
              });
              await refreshContactsAndThreads();
              setNfcPairingActive(false);
              await mod.stopNfcPairing();
            } catch (err) {
              setLastError(`[nfc] ${String(err)}`);
            }
          })();
        }),
        mod.addListener('onUwbRangingUpdate', (event) => {
          radarRef.current.updateUwbRanging(
            event.peerUsername,
            event.distanceMeters,
            event.azimuthDeg,
            event.elevationDeg
          );
          syncRadarState();
        })
      );
    }

    return () => {
      mounted = false;
      for (const s of subs) s.remove();
      void routerRef.current?.stopAll();
    };
  }, [bootstrapRouter, refreshContactsAndThreads, syncRadarState]);

  const createAccount = useCallback(
    async (username: string): Promise<LocalIdentity> => {
      const clean = username.trim().toLowerCase();
      if (!clean) throw new Error('Username is required');

      const db = dbRef.current;
      await db.init();

      const localIdentity = generateIdentity(clean);
      await saveLocalIdentityKeys(localIdentity);
      await db.saveIdentity(toPublicKeyBundle(localIdentity));
      setIdentity(localIdentity);
      await refreshContactsAndThreads();
      await bootstrapRouter(localIdentity);
      return localIdentity;
    },
    [bootstrapRouter, refreshContactsAndThreads]
  );

  const logout = useCallback(async () => {
    if (routerRef.current) {
      await routerRef.current.stopAll();
      routerRef.current = null;
    }
    internetRef.current = null;
    smsRef.current = null;
    radarRef.current.clear();
    lastLocationRef.current = null;
    await clearLocalIdentityKeys();
    await dbRef.current.clearAll();
    setIdentity(null);
    setContacts([]);
    setThreads([]);
    setDiscoveredPeers([]);
    setTransportStatuses([]);
    setSpatialPeers([]);
    setPointToSendTarget(null);
    setNfcPairingActive(false);
    setLastLocation(null);
    setSmsAutoFallbackState(false);
    setLastError(null);
  }, []);

  const sendText = useCallback(async (contactUsername: string, text: string) => {
    if (!routerRef.current) throw new Error('Chat engine not initialized');
    const record = await routerRef.current.sendTextMessage(contactUsername, text);
    setMessageVersion((v) => v + 1);
    await refreshContactsAndThreads();
    return record;
  }, [refreshContactsAndThreads]);

  const sendTextViaSms = useCallback(async (contactUsername: string, text: string) => {
    if (!routerRef.current) throw new Error('Chat engine not initialized');
    const record = await routerRef.current.sendTextMessage(contactUsername, text, {
      forceTransport: 'sms',
    });
    setMessageVersion((v) => v + 1);
    await refreshContactsAndThreads();
    return record;
  }, [refreshContactsAndThreads]);

  const sendQueuedMessageViaSms = useCallback(async (messageId: string) => {
    if (!routerRef.current) throw new Error('Chat engine not initialized');
    const sent = await routerRef.current.sendQueuedMessageViaSms(messageId);
    setMessageVersion((v) => v + 1);
    await refreshContactsAndThreads();
    return sent;
  }, [refreshContactsAndThreads]);

  const sendImage = useCallback(
    async (contactUsername: string, uri: string, fileName: string, mimeType: string) => {
      if (!routerRef.current) throw new Error('Chat engine not initialized');
      const base64 = await FileSystem.readAsStringAsync(uri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      const bytes = base64ToBytes(base64);
      const record = await routerRef.current.sendMediaMessage(
        contactUsername,
        fileName,
        mimeType,
        bytes
      );
      if (record.mediaId) {
        const transfer = await dbRef.current.getMediaTransfer(record.mediaId);
        await dbRef.current.updateMediaProgress(
          record.mediaId,
          transfer?.totalChunks ?? 1,
          transfer?.status ?? 'completed',
          uri
        );
      }
      setMessageVersion((v) => v + 1);
      await refreshContactsAndThreads();
      return record;
    },
    [refreshContactsAndThreads]
  );

  const addContactFromCard = useCallback(
    async (json: string): Promise<ContactRecord> => {
      const parsed = JSON.parse(json) as Partial<IdentityKeyBundle>;
      if (!parsed.username || !parsed.ed25519Pub || !parsed.x25519Pub) {
        throw new Error('Invalid contact card JSON (missing username or public keys)');
      }
      const cleanName = parsed.username.trim().toLowerCase();
      await dbRef.current.upsertContact({
        username: cleanName,
        ed25519Pub: parsed.ed25519Pub,
        x25519Pub: parsed.x25519Pub,
      });
      await refreshContactsAndThreads();
      const contact = await dbRef.current.getContact(cleanName);
      if (!contact) throw new Error('Failed to persist contact');
      return contact;
    },
    [refreshContactsAndThreads]
  );

  const lookupContactRemote = useCallback(async (username: string): Promise<LookupResult> => {
    if (!internetRef.current) throw new Error('Internet transport not available');
    return internetRef.current.lookupContact(username);
  }, []);

  const lookupAndAddContact = useCallback(
    async (
      username: string
    ): Promise<{ contact: ContactRecord | null; online: boolean; error?: string }> => {
      const clean = username.trim().toLowerCase();
      if (!clean) return { contact: null, online: false, error: 'Enter a username' };
      try {
        const res = await lookupContactRemote(clean);
        if (!res.found || !res.keyBundle) {
          return {
            contact: null,
            online: false,
            error: 'User not found on signaling server. Paste their offline Contact Card JSON instead.',
          };
        }
        await dbRef.current.upsertContact({
          username: res.keyBundle.username,
          ed25519Pub: res.keyBundle.ed25519Pub,
          x25519Pub: res.keyBundle.x25519Pub,
          lastSeenAt: res.online ? Date.now() : 0,
          lastTransport: res.online ? 'internet' : null,
        });
        await refreshContactsAndThreads();
        const saved = await dbRef.current.getContact(clean);
        return { contact: saved, online: res.online };
      } catch (err) {
        return { contact: null, online: false, error: String(err) };
      }
    },
    [lookupContactRemote, refreshContactsAndThreads]
  );

  const updateContactPhone = useCallback(
    async (username: string, phoneNumber: string | null) => {
      await dbRef.current.updateContactPhone(username, phoneNumber);
      await refreshContactsAndThreads();
      if (routerRef.current) {
        setTransportStatuses(routerRef.current.getStatuses());
      }
    },
    [refreshContactsAndThreads]
  );

  const verifyContact = useCallback(
    async (username: string, verified: boolean) => {
      await dbRef.current.markContactVerified(username, verified);
      await refreshContactsAndThreads();
    },
    [refreshContactsAndThreads]
  );

  const connectDiscoveredPeer = useCallback(async (peer: DiscoveredPeer) => {
    const adapter = routerRef.current?.getTransport(peer.transport);
    if (adapter?.connectPeer) {
      await adapter.connectPeer(peer.address);
    }
  }, []);

  const setTransportEnabled = useCallback(async (kind: TransportKind, enabled: boolean) => {
    await dbRef.current.setSetting(`${SETTING_ENABLED_PREFIX}${kind}`, String(enabled));
    await routerRef.current?.setTransportEnabled(kind, enabled);
    if (routerRef.current) {
      setTransportStatuses(routerRef.current.getStatuses());
    }
  }, []);

  const setSmsAutoFallback = useCallback(async (enabled: boolean) => {
    await dbRef.current.setSetting(SETTING_SMS_AUTO_FALLBACK, String(enabled));
    setSmsAutoFallbackState(enabled);
    routerRef.current?.setSmsAutoFallback(enabled);
  }, []);

  const setMeshRelayEnabled = useCallback(async (enabled: boolean) => {
    await dbRef.current.setSetting(SETTING_MESH_RELAY_ENABLED, String(enabled));
    setMeshRelayEnabledState(enabled);
    routerRef.current?.setMeshRelayEnabled(enabled);
  }, []);

  const setMeshGatewayEnabled = useCallback(async (enabled: boolean) => {
    await dbRef.current.setSetting(SETTING_MESH_GATEWAY_ENABLED, String(enabled));
    setMeshGatewayEnabledState(enabled);
    routerRef.current?.setMeshGatewayEnabled(enabled);
  }, []);

  const updateSignalingUrl = useCallback(async (url: string) => {
    const clean = url.trim();
    if (!clean) return;
    await dbRef.current.setSetting(SETTING_SIGNALING_URL, clean);
    setSignalingUrl(clean);
    if (internetRef.current) {
      await internetRef.current.setServerUrl(clean);
    }
  }, []);

  const requestPermissions = useCallback(async () => {
    const summary = await requestOfflineTransportPermissions();
    if (summary.granted && routerRef.current && identity) {
      await routerRef.current.startAll();
    }
    return summary.granted;
  }, [identity]);

  const refreshCurrentLocation = useCallback(async (): Promise<NativeLocationFix | null> => {
    const mod = getChatiteNativeModule();
    if (!mod) {
      setLastError('[gps] Native LocationManager unavailable (Android build required)');
      return null;
    }
    const fix = await mod.getCurrentLocation();
    if (fix) {
      lastLocationRef.current = fix;
      setLastLocation(fix);
    }
    refreshCapabilities();
    return fix;
  }, [refreshCapabilities]);

  const sendLocation = useCallback(
    async (contactUsername: string, sos = false, label?: string): Promise<MessageRecord> => {
      if (!routerRef.current) throw new Error('Chat engine not initialized');
      const fix = await refreshCurrentLocation();
      if (!fix) {
        throw new Error('Could not obtain GPS fix. Grant location permission and enable Location.');
      }
      const payload: LocationPayload = {
        lat: fix.lat,
        lon: fix.lon,
        accuracyMeters: fix.accuracyMeters,
        altitudeMeters: fix.altitudeMeters,
        label: label ?? (sos ? 'Emergency SOS' : 'Shared location'),
        sos,
        capturedAt: fix.timestamp || Date.now(),
      };
      const record = await routerRef.current.sendLocationMessage(contactUsername, payload);
      setMessageVersion((v) => v + 1);
      await refreshContactsAndThreads();
      return record;
    },
    [refreshContactsAndThreads, refreshCurrentLocation]
  );

  const importVerifiedPairingCard = useCallback(
    async (cardJson: string): Promise<ContactRecord> => {
      const card = verifyPairingCard(cardJson);
      await dbRef.current.upsertContact({
        username: card.username,
        ed25519Pub: card.ed25519Pub,
        x25519Pub: card.x25519Pub,
        verified: true,
        phoneNumber: card.phoneNumber,
        btAddress: card.btAddress,
        wifiDirectAddress: card.wifiDirectAddress,
      });
      await refreshContactsAndThreads();
      const contact = await dbRef.current.getContact(card.username);
      if (!contact) throw new Error('Failed to persist paired contact');
      return contact;
    },
    [refreshContactsAndThreads]
  );

  const exportSignedPairingCard = useCallback(() => {
    if (!identity) return '';
    return serializePairingCard(createSignedPairingCard(identity));
  }, [identity]);

  const startNfcPairing = useCallback(async (): Promise<boolean> => {
    const mod = getChatiteNativeModule();
    if (!mod || !identity) {
      setLastError('[nfc] Native NFC module unavailable (Android build required)');
      return false;
    }
    const cardJson = serializePairingCard(createSignedPairingCard(identity));
    const ok = await mod.startNfcPairing(cardJson);
    setNfcPairingActive(ok);
    refreshCapabilities();
    return ok;
  }, [identity, refreshCapabilities]);

  const stopNfcPairing = useCallback(async () => {
    const mod = getChatiteNativeModule();
    if (mod) {
      await mod.stopNfcPairing();
    }
    setNfcPairingActive(false);
  }, []);

  const requestLocationPermissions = useCallback(async () => {
    const summary = await requestLocationAndUwbPermissions();
    refreshCapabilities();
    return summary.granted;
  }, [refreshCapabilities]);

  const requestSmsPermissions = useCallback(async () => {
    const summary = await requestAndroidSmsPermissions();
    if (summary.granted && routerRef.current && identity) {
      await routerRef.current.setTransportEnabled('sms', true);
      setTransportStatuses(routerRef.current.getStatuses());
    }
    refreshCapabilities();
    return summary.granted;
  }, [identity, refreshCapabilities]);

  const exportMyContactCard = useCallback(() => {
    if (!identity) return '';
    return JSON.stringify(toPublicKeyBundle(identity), null, 2);
  }, [identity]);

  const getMediaLocalUri = useCallback(async (mediaId: string) => {
    const transfer = await dbRef.current.getMediaTransfer(mediaId);
    return transfer?.localUri ?? null;
  }, []);

  const value = useMemo<ChatEngineContextValue>(
    () => ({
      ready,
      identity,
      db: dbRef.current,
      router: routerRef.current,
      contacts,
      threads,
      discoveredPeers,
      transportStatuses,
      capabilities,
      spatialPeers,
      pointToSendTarget,
      nfcPairingActive,
      lastLocation,
      signalingUrl,
      smsAutoFallback,
      meshRelayEnabled,
      meshGatewayEnabled,
      meshStats,
      lastError,
      messageVersion,
      createAccount,
      logout,
      refreshContactsAndThreads,
      sendText,
      sendTextViaSms,
      sendQueuedMessageViaSms,
      sendLocation,
      sendImage,
      addContactFromCard,
      importVerifiedPairingCard,
      startNfcPairing,
      stopNfcPairing,
      refreshCurrentLocation,
      lookupAndAddContact,
      updateContactPhone,
      verifyContact,
      connectDiscoveredPeer,
      setTransportEnabled,
      setSmsAutoFallback,
      setMeshRelayEnabled,
      setMeshGatewayEnabled,
      updateSignalingUrl,
      requestPermissions,
      requestSmsPermissions,
      requestLocationPermissions,
      exportMyContactCard,
      exportSignedPairingCard,
      lookupContactRemote,
      getMediaLocalUri,
    }),
    [
      ready,
      identity,
      contacts,
      threads,
      discoveredPeers,
      transportStatuses,
      capabilities,
      spatialPeers,
      pointToSendTarget,
      nfcPairingActive,
      lastLocation,
      signalingUrl,
      smsAutoFallback,
      meshRelayEnabled,
      meshGatewayEnabled,
      meshStats,
      lastError,
      messageVersion,
      createAccount,
      logout,
      refreshContactsAndThreads,
      sendText,
      sendTextViaSms,
      sendQueuedMessageViaSms,
      sendLocation,
      sendImage,
      addContactFromCard,
      importVerifiedPairingCard,
      startNfcPairing,
      stopNfcPairing,
      refreshCurrentLocation,
      lookupAndAddContact,
      updateContactPhone,
      verifyContact,
      connectDiscoveredPeer,
      setTransportEnabled,
      setSmsAutoFallback,
      setMeshRelayEnabled,
      setMeshGatewayEnabled,
      updateSignalingUrl,
      requestPermissions,
      requestSmsPermissions,
      requestLocationPermissions,
      exportMyContactCard,
      exportSignedPairingCard,
      lookupContactRemote,
      getMediaLocalUri,
    ]
  );

  return <ChatEngineContext.Provider value={value}>{children}</ChatEngineContext.Provider>;
};

export function useChatEngine(): ChatEngineContextValue {
  const ctx = useContext(ChatEngineContext);
  if (!ctx) {
    throw new Error('useChatEngine must be used inside ChatEngineProvider');
  }
  return ctx;
}
