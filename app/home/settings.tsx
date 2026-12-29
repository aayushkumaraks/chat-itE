// File: app/home/settings.tsx
import { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Switch,
  TextInput,
  TouchableOpacity,
  ScrollView,
  Alert,
  Share,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useChatEngine } from '../../lib/ChatEngineContext';
import type { TransportKind } from '../../lib/protocol';

const TRANSPORT_TITLES: Record<TransportKind, string> = {
  wifi_direct: 'Wi-Fi Direct (AOSP P2P)',
  internet: 'Internet (WebRTC + Relay)',
  bluetooth: 'Bluetooth (BLE + RFCOMM)',
  sms: 'SMS Fallback (F-Droid SmsManager)',
};

export default function SettingsScreen() {
  const router = useRouter();
  const {
    identity,
    transportStatuses,
    capabilities,
    signalingUrl,
    smsAutoFallback,
    meshRelayEnabled,
    meshGatewayEnabled,
    meshStats,
    lastError,
    setTransportEnabled,
    setSmsAutoFallback,
    setMeshRelayEnabled,
    setMeshGatewayEnabled,
    updateSignalingUrl,
    requestPermissions,
    requestSmsPermissions,
    requestLocationPermissions,
    exportMyContactCard,
    logout,
  } = useChatEngine();

  const [urlDraft, setUrlDraft] = useState(signalingUrl);

  const handleSaveUrl = async () => {
    await updateSignalingUrl(urlDraft);
    Alert.alert('Saved', 'Signaling server URL updated and reconnecting.');
  };

  const handleShareCard = async () => {
    const card = exportMyContactCard();
    if (!card) return;
    await Share.share({
      title: `chat-itE Contact Card (@${identity?.username})`,
      message: card,
    });
  };

  const handlePermissions = async () => {
    const ok = await requestPermissions();
    Alert.alert(
      ok ? 'Permissions Granted' : 'Permissions Incomplete',
      ok
        ? 'Wi-Fi Direct, Bluetooth, and foreground service permissions are active.'
        : 'Some radio permissions were denied. Offline transports may not work until granted in Android settings.'
    );
  };

  const handleSmsPermissions = async () => {
    const ok = await requestSmsPermissions();
    Alert.alert(
      ok ? 'SMS Permissions Granted' : 'SMS Permissions Incomplete',
      ok
        ? 'Background encrypted SMS send/receive (CE1:) is now active.'
        : 'SEND_SMS / RECEIVE_SMS permissions were denied. Enable them in Android Settings to use emergency SMS fallback.'
    );
  };

  const handleLocationPermissions = async () => {
    const ok = await requestLocationPermissions();
    Alert.alert(
      ok ? 'Location / UWB Permissions Granted' : 'Permissions Incomplete',
      ok
        ? 'Pure-AOSP GPS pins, SOS beacons, and UWB capability checks are ready.'
        : 'Grant location permission in Android Settings for GPS pins and radar bearings.'
    );
  };

  const handleLogout = () => {
    Alert.alert(
      'Reset Identity & Wipe Data',
      'This will delete your local E2EE keys, contacts, and SQLite message history. Continue?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Wipe & Logout',
          style: 'destructive',
          onPress: async () => {
            await logout();
            router.replace('/signup');
          },
        },
      ]
    );
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={styles.sectionTitle}>Identity (Offline E2EE)</Text>
      <View style={styles.card}>
        <Text style={styles.label}>Username</Text>
        <Text style={styles.value}>@{identity?.username ?? '—'}</Text>
        <Text style={[styles.label, { marginTop: 10 }]}>Ed25519 Public Key</Text>
        <Text style={styles.mono} selectable numberOfLines={2}>
          {identity?.ed25519Pub ?? '—'}
        </Text>
        <TouchableOpacity style={styles.primaryBtn} onPress={() => void handleShareCard()}>
          <Text style={styles.btnText}>Share Offline Contact Card</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.sectionTitle}>Transports (AOSP / Zero Play Services)</Text>
      <View style={styles.card}>
        {transportStatuses.map((status) => (
          <View key={status.name} style={styles.row}>
            <View style={{ flex: 1 }}>
              <Text style={styles.rowTitle}>{TRANSPORT_TITLES[status.name]}</Text>
              <Text style={styles.rowSub}>
                State: {status.state} · Peers: {status.connectedPeers.length}
                {!status.supported ? ' (not available on this runtime)' : ''}
              </Text>
            </View>
            <Switch
              value={status.enabled}
              onValueChange={(val) => void setTransportEnabled(status.name, val)}
              trackColor={{ false: '#3a3a3c', true: '#0a84ff' }}
            />
          </View>
        ))}

        <View style={styles.row}>
          <View style={{ flex: 1, marginRight: 10 }}>
            <Text style={styles.rowTitle}>Auto-Fallback to SMS when Offline</Text>
            <Text style={styles.rowSub}>
              Automatically sends encrypted text via cellular SMS if Wi-Fi Direct, Internet, and Bluetooth are offline (carrier SMS rates apply).
            </Text>
          </View>
          <Switch
            value={smsAutoFallback}
            onValueChange={(val) => void setSmsAutoFallback(val)}
            trackColor={{ false: '#3a3a3c', true: '#ff9f0a' }}
          />
        </View>

        <TouchableOpacity style={styles.secondaryBtn} onPress={() => void handlePermissions()}>
          <Text style={styles.btnText}>Request Android Radio Permissions</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.secondaryBtn} onPress={() => void handleSmsPermissions()}>
          <Text style={styles.btnText}>Request Background SMS Permissions (F-Droid)</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.secondaryBtn} onPress={() => void handleLocationPermissions()}>
          <Text style={styles.btnText}>Request Location & UWB Permissions</Text>
        </TouchableOpacity>
        <Text style={[styles.rowSub, { marginTop: 10 }]}>
          NFC: {capabilities?.nfcSupported ? (capabilities.nfcEnabled ? 'Ready' : 'Disabled') : 'Unavailable'} · UWB: {capabilities?.uwbSupported ? 'HW Detected' : 'BLE/GPS Fallback'} · GPS: {capabilities?.gpsSupported ? 'Ready' : 'Unavailable'}
        </Text>
      </View>

      <Text style={styles.sectionTitle}>Multi-Hop DTN Mesh Relay</Text>
      <View style={styles.card}>
        <View style={styles.row}>
          <View style={{ flex: 1, marginRight: 10 }}>
            <Text style={styles.rowTitle}>Store-and-Forward Mesh Relay</Text>
            <Text style={styles.rowSub}>
              Carry opaque E2EE bundles over Wi-Fi Direct / BLE for offline peers. Relay nodes cannot read message contents.
            </Text>
          </View>
          <Switch
            value={meshRelayEnabled}
            onValueChange={(val) => void setMeshRelayEnabled(val)}
            trackColor={{ false: '#3a3a3c', true: '#30d158' }}
          />
        </View>
        <View style={styles.row}>
          <View style={{ flex: 1, marginRight: 10 }}>
            <Text style={styles.rowTitle}>Internet Gateway Bridge</Text>
            <Text style={styles.rowSub}>
              Bridge cached offline E2EE bundles onto the relay server when Internet returns.
            </Text>
          </View>
          <Switch
            value={meshGatewayEnabled}
            onValueChange={(val) => void setMeshGatewayEnabled(val)}
            trackColor={{ false: '#3a3a3c', true: '#0a84ff' }}
          />
        </View>
        <Text style={[styles.rowSub, { marginTop: 10 }]}>
          Cached bundles: {meshStats.cachedBundles} · Relayed: {meshStats.relayedCount} · Bridged: {meshStats.bridgedToInternetCount}
        </Text>
      </View>

      <Text style={styles.sectionTitle}>Signaling & E2EE Relay Server</Text>
      <View style={styles.card}>
        <TextInput
          value={urlDraft}
          onChangeText={setUrlDraft}
          placeholder="ws://192.168.1.10:9000"
          placeholderTextColor="#777"
          style={styles.input}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <TouchableOpacity style={styles.primaryBtn} onPress={() => void handleSaveUrl()}>
          <Text style={styles.btnText}>Save & Reconnect</Text>
        </TouchableOpacity>
      </View>

      {lastError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorTitle}>Latest Transport Diagnostic</Text>
          <Text style={styles.errorText}>{lastError}</Text>
        </View>
      ) : null}

      <TouchableOpacity style={styles.dangerBtn} onPress={handleLogout}>
        <Text style={styles.btnText}>Wipe Local Keys & Logout</Text>
      </TouchableOpacity>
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
    marginTop: 14,
  },
  card: {
    backgroundColor: '#1c1c1e',
    borderRadius: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: '#2c2c2e',
  },
  label: {
    color: '#888',
    fontSize: 12,
  },
  value: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
    marginTop: 2,
  },
  mono: {
    color: '#bbb',
    fontSize: 11,
    fontFamily: 'SpaceMono',
    marginTop: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#2c2c2e',
  },
  rowTitle: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
  rowSub: {
    color: '#888',
    fontSize: 12,
    marginTop: 2,
  },
  input: {
    backgroundColor: '#2c2c2e',
    color: '#fff',
    padding: 12,
    borderRadius: 8,
    fontSize: 14,
    marginBottom: 10,
  },
  primaryBtn: {
    backgroundColor: '#0a84ff',
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: 'center',
    marginTop: 12,
  },
  secondaryBtn: {
    backgroundColor: '#3a3a3c',
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: 'center',
    marginTop: 12,
  },
  dangerBtn: {
    backgroundColor: '#ff453a',
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: 'center',
    marginTop: 24,
  },
  btnText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 14,
  },
  errorBox: {
    backgroundColor: '#ff453a22',
    borderColor: '#ff453a',
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    marginTop: 16,
  },
  errorTitle: {
    color: '#ff453a',
    fontWeight: '700',
    fontSize: 12,
  },
  errorText: {
    color: '#ffb3ae',
    fontSize: 12,
    marginTop: 4,
  },
});
