// File: app/home/radar.tsx
import { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  Alert,
  Share,
} from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useChatEngine } from '../../lib/ChatEngineContext';

const RADAR_SIZE = 240;
const RADAR_RADIUS = RADAR_SIZE / 2;

function formatDistance(meters: number): string {
  if (meters < 1000) return `${meters.toFixed(meters < 10 ? 1 : 0)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

export default function RadarScreen() {
  const router = useRouter();
  const {
    capabilities,
    spatialPeers,
    pointToSendTarget,
    nfcPairingActive,
    lastLocation,
    meshRelayEnabled,
    meshGatewayEnabled,
    meshStats,
    startNfcPairing,
    stopNfcPairing,
    importVerifiedPairingCard,
    exportSignedPairingCard,
    refreshCurrentLocation,
    requestLocationPermissions,
  } = useChatEngine();

  const [cardInput, setCardInput] = useState('');

  const handleToggleNfc = async () => {
    if (nfcPairingActive) {
      await stopNfcPairing();
      return;
    }
    const ok = await startNfcPairing();
    if (!ok) {
      Alert.alert(
        'NFC Unavailable',
        'NFC hardware is missing or disabled. You can share or paste a Signed Pairing Card below.'
      );
    }
  };

  const handleShareSignedCard = async () => {
    const card = exportSignedPairingCard();
    if (!card) return;
    await Share.share({
      title: 'chat-itE Signed Pairing Card',
      message: card,
    });
  };

  const handleImportCard = async () => {
    const clean = cardInput.trim();
    if (!clean) return;
    try {
      const contact = await importVerifiedPairingCard(clean);
      setCardInput('');
      Alert.alert(
        'Verified Contact Paired',
        `@${contact.username} passed Ed25519 signature verification and was marked Verified.`
      );
    } catch (err) {
      Alert.alert('Pairing Card Rejected', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRefreshGps = async () => {
    const ok = await requestLocationPermissions();
    if (!ok) {
      Alert.alert('Location Permission Needed', 'Grant location permission for GPS bearings & SOS pins.');
      return;
    }
    const fix = await refreshCurrentLocation();
    if (!fix) {
      Alert.alert('No GPS Fix Yet', 'Enable Location services and retry.');
    }
  };

  // Scale radar ring dynamically to farthest active peer (min 10m)
  const maxDist = Math.max(10, ...spatialPeers.map((p) => p.distanceMeters));

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      {/* NFC Tap-to-Pair */}
      <Text style={styles.sectionTitle}>NFC Tap-to-Pair (HCE + ReaderMode)</Text>
      <View style={styles.card}>
        <Text style={styles.cardSub}>
          Tap two unlocked Android devices running chat-itE to exchange Ed25519-signed keys with zero server and anti-MITM verification.
        </Text>
        <TouchableOpacity
          style={[styles.primaryBtn, nfcPairingActive && styles.activeBtn]}
          onPress={() => void handleToggleNfc()}
        >
          <Ionicons
            name="wifi-outline"
            size={18}
            color="#fff"
            style={{ transform: [{ rotate: '90deg' }], marginRight: 6 }}
          />
          <Text style={styles.btnText}>
            {nfcPairingActive ? 'Listening — Hold Phones Back-to-Back' : 'Start NFC Tap-to-Pair'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.secondaryBtn} onPress={() => void handleShareSignedCard()}>
          <Text style={styles.btnText}>Share Signed Pairing Card</Text>
        </TouchableOpacity>

        <TextInput
          value={cardInput}
          onChangeText={setCardInput}
          placeholder="Or paste Signed Pairing Card JSON..."
          placeholderTextColor="#777"
          style={styles.input}
          multiline
          autoCapitalize="none"
        />
        <TouchableOpacity
          style={[styles.secondaryBtn, !cardInput.trim() && { opacity: 0.5 }]}
          onPress={() => void handleImportCard()}
          disabled={!cardInput.trim()}
        >
          <Text style={styles.btnText}>Verify & Pair Card</Text>
        </TouchableOpacity>
      </View>

      {/* Spatial Radar */}
      <Text style={styles.sectionTitle}>Spatial Radar (UWB / BLE / GPS)</Text>
      <View style={styles.card}>
        <View style={styles.radarWrap}>
          <View style={styles.radarOuter}>
            <View style={styles.radarMid} />
            <View style={styles.radarInner} />
            <View style={styles.radarCrossV} />
            <View style={styles.radarCrossH} />
            <View style={styles.radarCenter} />

            {spatialPeers.map((peer) => {
              const r = Math.min(RADAR_RADIUS - 16, (peer.distanceMeters / maxDist) * (RADAR_RADIUS - 16));
              const angleRad = (((peer.azimuthDeg ?? 0) - 90) * Math.PI) / 180;
              const x = RADAR_RADIUS + r * Math.cos(angleRad) - 10;
              const y = RADAR_RADIUS + r * Math.sin(angleRad) - 10;
              const isTarget = pointToSendTarget?.username === peer.username;
              return (
                <TouchableOpacity
                  key={peer.username}
                  onPress={() =>
                    router.push({
                      pathname: '/chat/[contact]' as const,
                      params: { contact: peer.username },
                    })
                  }
                  style={[
                    styles.peerDot,
                    {
                      left: x,
                      top: y,
                      backgroundColor:
                        peer.source === 'uwb'
                          ? '#30d158'
                          : isTarget
                          ? '#ff9f0a'
                          : '#0a84ff',
                    },
                  ]}
                >
                  <Text style={styles.peerDotLabel}>
                    {peer.username.slice(0, 1).toUpperCase()}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
          <Text style={styles.radarScale}>Range: {formatDistance(maxDist)}</Text>
        </View>

        {pointToSendTarget ? (
          <TouchableOpacity
            style={styles.pointBanner}
            onPress={() =>
              router.push({
                pathname: '/chat/[contact]' as const,
                params: { contact: pointToSendTarget.username },
              })
            }
          >
            <Text style={styles.pointTitle}>
              Point-to-Send Target: @{pointToSendTarget.username}
            </Text>
            <Text style={styles.pointSub}>
              {formatDistance(pointToSendTarget.distanceMeters)} · {pointToSendTarget.source.toUpperCase()} · Tap to open chat
            </Text>
          </TouchableOpacity>
        ) : null}

        {spatialPeers.length === 0 ? (
          <Text style={styles.empty}>
            No ranged peers yet. Receive a GPS pin or connect over UWB/BLE to plot peers here.
          </Text>
        ) : (
          spatialPeers.map((peer) => (
            <TouchableOpacity
              key={`row-${peer.username}`}
              style={styles.peerRow}
              onPress={() =>
                router.push({
                  pathname: '/chat/[contact]' as const,
                  params: { contact: peer.username },
                })
              }
            >
              <View>
                <Text style={styles.peerName}>@{peer.username}</Text>
                <Text style={styles.peerMeta}>
                  {peer.source.toUpperCase()} · {formatDistance(peer.distanceMeters)}
                  {peer.azimuthDeg !== null ? ` · ${Math.round(peer.azimuthDeg)}°` : ''}
                </Text>
              </View>
              <Ionicons name="chevron-forward" size={18} color="#888" />
            </TouchableOpacity>
          ))
        )}

        <TouchableOpacity style={styles.secondaryBtn} onPress={() => void handleRefreshGps()}>
          <Text style={styles.btnText}>
            {lastLocation
              ? `GPS Fix: ${lastLocation.lat.toFixed(4)}, ${lastLocation.lon.toFixed(4)} (Refresh)`
              : 'Refresh Pure-AOSP GPS Fix'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Hardware Capabilities */}
      <Text style={styles.sectionTitle}>Hardware Capabilities (AOSP)</Text>
      <View style={styles.card}>
        <View style={styles.capGrid}>
          {[
            ['NFC', capabilities?.nfcSupported ? (capabilities.nfcEnabled ? 'Ready' : 'Off') : 'N/A'],
            ['UWB', capabilities?.uwbSupported ? (capabilities.uwbPermission ? 'HW Ready' : 'No Perm') : 'Fallback'],
            ['GPS', capabilities?.gpsSupported ? (capabilities.locationPermission ? 'Ready' : 'No Perm') : 'N/A'],
            ['Wi-Fi P2P', capabilities?.wifiDirect ? 'Ready' : 'N/A'],
            ['BT / BLE', capabilities?.bluetooth ? 'Ready' : 'N/A'],
            ['SMS', capabilities?.telephony ? (capabilities.smsPermissions ? 'Ready' : 'No Perm') : 'N/A'],
          ].map(([label, state]) => (
            <View key={label} style={styles.capPill}>
              <Text style={styles.capLabel}>{label}</Text>
              <Text
                style={[
                  styles.capValue,
                  state === 'Ready' || state === 'HW Ready' ? styles.capOk : styles.capMuted,
                ]}
              >
                {state}
              </Text>
            </View>
          ))}
        </View>
        <View style={styles.meshRow}>
          <Text style={styles.meshText}>
            DTN Mesh Relay: {meshRelayEnabled ? 'ON' : 'OFF'} · Gateway: {meshGatewayEnabled ? 'ON' : 'OFF'}
          </Text>
          <Text style={styles.meshSub}>
            Cached: {meshStats.cachedBundles} · Relayed: {meshStats.relayedCount} · Bridged: {meshStats.bridgedToInternetCount}
          </Text>
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  content: {
    padding: 16,
    paddingBottom: 40,
  },
  sectionTitle: {
    color: '#999',
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginBottom: 8,
    marginTop: 12,
  },
  card: {
    backgroundColor: '#1c1c1e',
    borderRadius: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: '#2c2c2e',
  },
  cardSub: {
    color: '#aaa',
    fontSize: 12,
    lineHeight: 17,
    marginBottom: 12,
  },
  primaryBtn: {
    backgroundColor: '#0a84ff',
    paddingVertical: 12,
    borderRadius: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  activeBtn: {
    backgroundColor: '#30d158',
  },
  secondaryBtn: {
    backgroundColor: '#2c2c2e',
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: 'center',
    marginTop: 10,
  },
  btnText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 13,
  },
  input: {
    backgroundColor: '#121212',
    borderColor: '#3a3a3c',
    borderWidth: 1,
    borderRadius: 8,
    color: '#fff',
    padding: 10,
    fontSize: 12,
    marginTop: 12,
    minHeight: 60,
    textAlignVertical: 'top',
  },
  radarWrap: {
    alignItems: 'center',
    paddingVertical: 10,
  },
  radarOuter: {
    width: RADAR_SIZE,
    height: RADAR_SIZE,
    borderRadius: RADAR_RADIUS,
    backgroundColor: '#0f161e',
    borderWidth: 1,
    borderColor: '#0a84ff66',
    justifyContent: 'center',
    alignItems: 'center',
    position: 'relative',
  },
  radarMid: {
    position: 'absolute',
    width: RADAR_SIZE * 0.66,
    height: RADAR_SIZE * 0.66,
    borderRadius: RADAR_RADIUS * 0.66,
    borderWidth: 1,
    borderColor: '#0a84ff33',
  },
  radarInner: {
    position: 'absolute',
    width: RADAR_SIZE * 0.33,
    height: RADAR_SIZE * 0.33,
    borderRadius: RADAR_RADIUS * 0.33,
    borderWidth: 1,
    borderColor: '#0a84ff33',
  },
  radarCrossV: {
    position: 'absolute',
    width: 1,
    height: RADAR_SIZE,
    backgroundColor: '#0a84ff22',
  },
  radarCrossH: {
    position: 'absolute',
    width: RADAR_SIZE,
    height: 1,
    backgroundColor: '#0a84ff22',
  },
  radarCenter: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#fff',
  },
  peerDot: {
    position: 'absolute',
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  peerDotLabel: {
    color: '#000',
    fontWeight: '700',
    fontSize: 10,
  },
  radarScale: {
    color: '#888',
    fontSize: 11,
    marginTop: 8,
  },
  pointBanner: {
    backgroundColor: '#30d15822',
    borderColor: '#30d158',
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    marginTop: 8,
  },
  pointTitle: {
    color: '#30d158',
    fontWeight: '700',
    fontSize: 13,
  },
  pointSub: {
    color: '#c8f7d4',
    fontSize: 11,
    marginTop: 2,
  },
  empty: {
    color: '#777',
    fontSize: 12,
    textAlign: 'center',
    paddingVertical: 10,
  },
  peerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#2c2c2e',
  },
  peerName: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
  peerMeta: {
    color: '#888',
    fontSize: 12,
    marginTop: 2,
  },
  capGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  capPill: {
    width: '30%',
    backgroundColor: '#2c2c2e',
    borderRadius: 8,
    padding: 10,
    alignItems: 'center',
  },
  capLabel: {
    color: '#aaa',
    fontSize: 11,
    fontWeight: '600',
  },
  capValue: {
    fontSize: 12,
    fontWeight: '700',
    marginTop: 2,
  },
  capOk: {
    color: '#30d158',
  },
  capMuted: {
    color: '#ff9f0a',
  },
  meshRow: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#2c2c2e',
  },
  meshText: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '600',
  },
  meshSub: {
    color: '#888',
    fontSize: 11,
    marginTop: 2,
  },
});
