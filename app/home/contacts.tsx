// File: app/home/contacts.tsx
import { useState } from 'react';
import {
  View,
  Text,
  FlatList,
  StyleSheet,
  TouchableOpacity,
  Modal,
  TextInput,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import { useRouter } from 'expo-router';
import { FAB } from 'react-native-paper';
import { useChatEngine } from '../../lib/ChatEngineContext';
import type { TransportKind } from '../../lib/protocol';

const TRANSPORT_TAG: Record<TransportKind, string> = {
  wifi_direct: 'WD',
  internet: 'NET',
  bluetooth: 'BT',
  sms: 'SMS',
};

export default function ContactsScreen() {
  const router = useRouter();
  const {
    contacts,
    discoveredPeers,
    router: transportRouter,
    lookupAndAddContact,
    addContactFromCard,
    updateContactPhone,
    connectDiscoveredPeer,
  } = useChatEngine();

  const [modalVisible, setModalVisible] = useState(false);
  const [mode, setMode] = useState<'username' | 'card'>('username');
  const [input, setInput] = useState('');
  const [phoneInput, setPhoneInput] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleAdd = async () => {
    const clean = input.trim();
    if (!clean) {
      setError(mode === 'username' ? 'Enter a username' : 'Paste Contact Card JSON');
      return;
    }
    setLoading(true);
    setError('');

    try {
      let addedUsername: string | null = null;
      if (mode === 'username') {
        const res = await lookupAndAddContact(clean);
        if (!res.contact) {
          setError(res.error ?? 'User not found');
          return;
        }
        addedUsername = res.contact.username;
      } else {
        const added = await addContactFromCard(clean);
        addedUsername = added.username;
      }
      if (addedUsername && phoneInput.trim()) {
        await updateContactPhone(addedUsername, phoneInput.trim());
      }
      setInput('');
      setPhoneInput('');
      setModalVisible(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const renderAvailability = (username: string, hasPhone: boolean) => {
    const active: TransportKind[] = [];
    (['wifi_direct', 'internet', 'bluetooth'] as TransportKind[]).forEach((kind) => {
      const adapter = transportRouter?.getTransport(kind);
      if (adapter && adapter.isPeerReachable(username)) {
        active.push(kind);
      }
    });
    if (hasPhone && transportRouter?.isTransportEnabled('sms')) {
      active.push('sms');
    }
    if (active.length === 0) {
      return <Text style={styles.offlineTag}>Offline</Text>;
    }
    return (
      <View style={styles.tagsRow}>
        {active.map((kind) => (
          <View
            key={kind}
            style={[styles.tagPill, kind === 'sms' && styles.smsPill]}
          >
            <Text style={[styles.tagText, kind === 'sms' && styles.smsText]}>
              {TRANSPORT_TAG[kind]}
            </Text>
          </View>
        ))}
      </View>
    );
  };

  return (
    <View style={styles.container}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <Text style={styles.sectionTitle}>Nearby Offline Peers (Wi-Fi Direct / BT)</Text>
        {discoveredPeers.length === 0 ? (
          <Text style={styles.emptySmall}>
            Scanning for nearby chat-itE devices...
          </Text>
        ) : (
          discoveredPeers.map((peer) => (
            <View key={`${peer.transport}:${peer.peerId}`} style={styles.peerRow}>
              <View>
                <Text style={styles.peerName}>{peer.username || peer.address}</Text>
                <Text style={styles.peerMeta}>
                  {TRANSPORT_TAG[peer.transport]} · {peer.address}
                </Text>
              </View>
              <TouchableOpacity
                style={styles.connectBtn}
                onPress={() => void connectDiscoveredPeer(peer)}
              >
                <Text style={styles.connectBtnText}>Connect</Text>
              </TouchableOpacity>
            </View>
          ))
        )}

        <Text style={[styles.sectionTitle, { marginTop: 24 }]}>Saved Contacts</Text>
        <FlatList
          data={contacts}
          scrollEnabled={false}
          keyExtractor={(item) => item.username}
          renderItem={({ item }) => (
            <TouchableOpacity
              style={styles.contactItem}
              onPress={() =>
                router.push({
                  pathname: '/chat/[contact]' as const,
                  params: { contact: item.username },
                })
              }
            >
              <View style={styles.contactInfo}>
                <Text style={styles.contactName}>
                  {item.verified ? '🛡 ' : ''}
                  {item.displayName || item.username}
                </Text>
                <Text style={styles.contactMeta}>
                  @{item.username}
                  {item.lastTransport ? ` · last via ${TRANSPORT_TAG[item.lastTransport]}` : ''}
                </Text>
              </View>
              {renderAvailability(item.username, Boolean(item.phoneNumber))}
            </TouchableOpacity>
          )}
          ListEmptyComponent={
            <Text style={styles.emptySmall}>
              No saved contacts yet. Tap + to lookup by username or import an offline Contact Card.
            </Text>
          }
        />
      </ScrollView>

      <FAB
        icon="account-plus"
        style={styles.fab}
        color="#fff"
        onPress={() => {
          setError('');
          setModalVisible(true);
        }}
      />

      <Modal visible={modalVisible} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={styles.modalBox}>
            <Text style={styles.modalTitle}>Add Contact</Text>

            <View style={styles.modeSwitch}>
              <TouchableOpacity
                style={[styles.modeBtn, mode === 'username' && styles.modeBtnActive]}
                onPress={() => {
                  setMode('username');
                  setError('');
                  setInput('');
                }}
              >
                <Text style={styles.modeText}>Server Lookup</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modeBtn, mode === 'card' && styles.modeBtnActive]}
                onPress={() => {
                  setMode('card');
                  setError('');
                  setInput('');
                }}
              >
                <Text style={styles.modeText}>Offline Card</Text>
              </TouchableOpacity>
            </View>

            <TextInput
              value={input}
              onChangeText={setInput}
              placeholder={
                mode === 'username'
                  ? 'Enter username (e.g. alice)'
                  : 'Paste Contact Card JSON from Settings'
              }
              placeholderTextColor="#888"
              style={[styles.modalInput, mode === 'card' && styles.multilineInput]}
              autoCapitalize="none"
              multiline={mode === 'card'}
            />

            <TextInput
              value={phoneInput}
              onChangeText={setPhoneInput}
              placeholder="Optional phone # for emergency SMS (e.g. +919876543210)"
              placeholderTextColor="#888"
              style={styles.modalInput}
              keyboardType="phone-pad"
            />

            {error ? <Text style={styles.error}>{error}</Text> : null}

            <View style={styles.modalButtons}>
              <TouchableOpacity
                style={styles.btnCancel}
                onPress={() => {
                  setModalVisible(false);
                  setError('');
                }}
              >
                <Text style={styles.btnCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.btnAdd}
                onPress={() => void handleAdd()}
                disabled={loading}
              >
                {loading ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <Text style={styles.btnText}>Add</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 100,
  },
  sectionTitle: {
    color: '#999',
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginBottom: 8,
  },
  emptySmall: {
    color: '#666',
    fontSize: 13,
    paddingVertical: 10,
  },
  peerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#1c1c1e',
    padding: 12,
    borderRadius: 10,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#2c2c2e',
  },
  peerName: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
  peerMeta: {
    color: '#888',
    fontSize: 12,
    marginTop: 2,
  },
  connectBtn: {
    backgroundColor: '#30d158',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  connectBtnText: {
    color: '#000',
    fontWeight: '700',
    fontSize: 13,
  },
  contactItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 14,
    backgroundColor: '#1c1c1e',
    borderRadius: 10,
    marginBottom: 8,
  },
  contactInfo: {
    flex: 1,
    marginRight: 8,
  },
  contactName: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  contactMeta: {
    color: '#888',
    fontSize: 12,
    marginTop: 2,
  },
  tagsRow: {
    flexDirection: 'row',
    gap: 4,
  },
  tagPill: {
    backgroundColor: '#0a84ff33',
    borderColor: '#0a84ff',
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  tagText: {
    color: '#0a84ff',
    fontSize: 10,
    fontWeight: '700',
  },
  smsPill: {
    backgroundColor: '#ff9f0a22',
    borderColor: '#ff9f0a',
  },
  smsText: {
    color: '#ff9f0a',
  },
  offlineTag: {
    color: '#666',
    fontSize: 12,
  },
  fab: {
    position: 'absolute',
    right: 20,
    bottom: 24,
    backgroundColor: '#0a84ff',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: '#000000bb',
    justifyContent: 'center',
    padding: 20,
  },
  modalBox: {
    backgroundColor: '#1e1e1e',
    padding: 20,
    borderRadius: 14,
  },
  modalTitle: {
    color: 'white',
    fontSize: 18,
    fontWeight: '700',
    marginBottom: 14,
  },
  modeSwitch: {
    flexDirection: 'row',
    marginBottom: 14,
    backgroundColor: '#2c2c2e',
    borderRadius: 8,
    padding: 2,
  },
  modeBtn: {
    flex: 1,
    paddingVertical: 8,
    alignItems: 'center',
    borderRadius: 6,
  },
  modeBtnActive: {
    backgroundColor: '#0a84ff',
  },
  modeText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '600',
  },
  modalInput: {
    borderWidth: 1,
    borderColor: '#3a3a3c',
    backgroundColor: '#2a2a2a',
    color: '#fff',
    borderRadius: 8,
    padding: 12,
    marginBottom: 10,
    fontSize: 14,
  },
  multilineInput: {
    minHeight: 110,
    textAlignVertical: 'top',
  },
  modalButtons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    marginTop: 6,
  },
  btnCancel: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginRight: 8,
  },
  btnCancelText: {
    color: '#aaa',
    fontWeight: '600',
  },
  btnAdd: {
    backgroundColor: '#0a84ff',
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 8,
    minWidth: 70,
    alignItems: 'center',
  },
  btnText: {
    color: 'white',
    fontWeight: '600',
  },
  error: {
    color: '#ff453a',
    marginBottom: 8,
    fontSize: 13,
  },
});
