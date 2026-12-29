// File: app/home/messages.tsx
import { View, Text, FlatList, StyleSheet, TouchableOpacity } from 'react-native';
import { useRouter } from 'expo-router';
import { useChatEngine } from '../../lib/ChatEngineContext';
import type { TransportKind } from '../../lib/protocol';

const TRANSPORT_LABEL: Record<TransportKind, string> = {
  wifi_direct: 'Wi-Fi Direct',
  internet: 'Internet',
  bluetooth: 'Bluetooth',
  sms: 'SMS',
};

function formatTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export default function MessagesScreen() {
  const router = useRouter();
  const { identity, threads, transportStatuses } = useChatEngine();

  const activeLabels = transportStatuses
    .filter((s) => s.enabled && (s.state === 'connected' || s.state === 'discovering' || s.state === 'advertising'))
    .map((s) => TRANSPORT_LABEL[s.name]);

  return (
    <View style={styles.container}>
      <View style={styles.statusBanner}>
        <Text style={styles.identityText}>@{identity?.username ?? '...'}</Text>
        <Text style={styles.bannerText}>
          {activeLabels.length > 0 ? activeLabels.join(' · ') : 'Offline mode (messages queue locally)'}
        </Text>
      </View>

      <FlatList
        data={threads}
        keyExtractor={(item) => item.contactUsername}
        renderItem={({ item }) => (
          <TouchableOpacity
            onPress={() =>
              router.push({
                pathname: '/chat/[contact]' as const,
                params: { contact: item.contactUsername },
              })
            }
            style={styles.item}
          >
            <View style={styles.itemLeft}>
              <Text style={styles.contact}>
                {item.displayName || item.contactUsername}
              </Text>
              <Text style={styles.message} numberOfLines={1}>
                {item.kind === 'media'
                  ? `📷 ${item.lastMessage}`
                  : item.kind === 'location'
                  ? item.lastMessage.includes('"sos":true')
                    ? '🆘 Emergency SOS Pin'
                    : '📍 Shared Location'
                  : item.lastMessage}
              </Text>
              {item.transportUsed ? (
                <Text style={styles.transportBadge}>
                  via {TRANSPORT_LABEL[item.transportUsed]}
                </Text>
              ) : (
                <Text style={styles.queuedBadge}>queued offline</Text>
              )}
            </View>
            <View style={styles.itemRight}>
              <Text style={styles.timestamp}>{formatTime(item.timestamp)}</Text>
              {item.isLocal ? (
                <Text style={styles.status}>
                  {item.status === 'delivered'
                    ? '✓✓'
                    : item.status === 'sent'
                    ? '✓'
                    : '⏳'}
                </Text>
              ) : null}
            </View>
          </TouchableOpacity>
        )}
        ListEmptyComponent={
          <Text style={styles.empty}>
            No conversations yet. Open Contacts to add someone online or nearby.
          </Text>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
    padding: 16,
  },
  statusBanner: {
    backgroundColor: '#1c1c1e',
    padding: 12,
    borderRadius: 10,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#2c2c2e',
  },
  identityText: {
    color: '#fff',
    fontWeight: '700',
    fontSize: 15,
  },
  bannerText: {
    color: '#0a84ff',
    fontSize: 12,
    marginTop: 2,
  },
  item: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 14,
    borderBottomColor: '#242426',
    borderBottomWidth: 1,
  },
  itemLeft: {
    flex: 1,
    marginRight: 12,
  },
  itemRight: {
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  contact: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  message: {
    color: '#bbb',
    fontSize: 14,
    marginTop: 3,
  },
  transportBadge: {
    color: '#30d158',
    fontSize: 11,
    marginTop: 4,
  },
  queuedBadge: {
    color: '#ff9f0a',
    fontSize: 11,
    marginTop: 4,
  },
  timestamp: {
    color: '#888',
    fontSize: 12,
  },
  status: {
    color: '#0a84ff',
    fontSize: 12,
    marginTop: 4,
    fontWeight: '600',
  },
  empty: {
    color: '#888',
    marginTop: 40,
    textAlign: 'center',
    lineHeight: 20,
  },
});
