// File: app/chat/[contact].tsx
import { useEffect, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  TouchableOpacity,
  Modal,
  Alert,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import MessageBubble from '../../components/MessageBubble';
import { computeSafetyNumber } from '../../lib/crypto';
import type { ContactRecord, MessageRecord } from '../../lib/db';
import { useChatEngine } from '../../lib/ChatEngineContext';
import type { TransportKind } from '../../lib/protocol';
import { estimateSegmentsForPlaintext } from '../../lib/smsCodec';

const TRANSPORT_LABEL: Record<TransportKind, string> = {
  wifi_direct: 'Wi-Fi Direct',
  internet: 'Internet',
  bluetooth: 'Bluetooth',
  sms: 'SMS',
};

export default function ChatScreen() {
  const { contact } = useLocalSearchParams<{ contact: string }>();
  const contactUsername = typeof contact === 'string' ? contact.toLowerCase() : '';
  const nav = useRouter();

  const {
    db,
    identity,
    router: transportRouter,
    messageVersion,
    sendText,
    sendTextViaSms,
    sendLocation,
    sendImage,
    updateContactPhone,
    verifyContact,
    getMediaLocalUri,
  } = useChatEngine();

  const [contactRecord, setContactRecord] = useState<ContactRecord | null>(null);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [mediaUris, setMediaUris] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState('');
  const [phoneDraft, setPhoneDraft] = useState('');
  const [verifyModalOpen, setVerifyModalOpen] = useState(false);

  const activeTransport = contactUsername
    ? transportRouter?.getBestTransportForPeer(contactUsername) ?? null
    : null;
  const canSendManualSms = Boolean(
    !activeTransport &&
      contactRecord?.phoneNumber &&
      transportRouter?.isTransportEnabled('sms')
  );
  const draftSegments = draft.trim()
    ? estimateSegmentsForPlaintext(draft.trim(), identity?.username || 'user')
    : 0;

  useEffect(() => {
    if (!contactUsername) return;
    let active = true;
    const load = async () => {
      const [rec, msgs] = await Promise.all([
        db.getContact(contactUsername),
        db.getMessagesForContact(contactUsername),
      ]);
      if (!active) return;
      setContactRecord(rec);
      setPhoneDraft(rec?.phoneNumber ?? '');
      setMessages(msgs);

      const nextUris: Record<string, string> = {};
      for (const m of msgs) {
        if (m.mediaId) {
          const uri = await getMediaLocalUri(m.mediaId);
          if (uri) nextUris[m.mediaId] = uri;
        }
      }
      if (active) setMediaUris(nextUris);
    };
    void load();
    return () => {
      active = false;
    };
  }, [contactUsername, db, messageVersion, getMediaLocalUri]);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || !contactUsername) return;
    setDraft('');
    try {
      await sendText(contactUsername, text);
    } catch (err) {
      Alert.alert('Cannot send message', String(err));
      setDraft(text);
    }
  };

  const handleSendViaSms = async () => {
    const text = draft.trim();
    if (!text || !contactUsername) return;
    setDraft('');
    try {
      const rec = await sendTextViaSms(contactUsername, text);
      if (rec.transportUsed !== 'sms') {
        Alert.alert(
          'SMS not sent',
          'Encrypted SMS could not be dispatched (check permissions, phone number, or message length). Message stays queued offline.'
        );
      }
    } catch (err) {
      Alert.alert('SMS send failed', String(err));
      setDraft(text);
    }
  };

  const handleSavePhone = async () => {
    if (!contactUsername) return;
    await updateContactPhone(contactUsername, phoneDraft.trim() || null);
    const updated = await db.getContact(contactUsername);
    setContactRecord(updated);
    Alert.alert('Saved', 'Emergency SMS phone number updated.');
  };

  const handleLocationMenu = () => {
    if (!contactUsername) return;
    Alert.alert(
      'Share Encrypted Location',
      'Uses pure-AOSP GPS LocationManager. Emergency SOS automatically falls back to encrypted SMS if offline.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Share Location Pin',
          onPress: async () => {
            try {
              await sendLocation(contactUsername, false);
            } catch (err) {
              Alert.alert('Location Error', String(err));
            }
          },
        },
        {
          text: 'Send 🆘 SOS Pin',
          style: 'destructive',
          onPress: async () => {
            try {
              await sendLocation(contactUsername, true);
            } catch (err) {
              Alert.alert('SOS Error', String(err));
            }
          },
        },
      ]
    );
  };

  const handlePickImage = async () => {
    if (!contactUsername) return;
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.7,
    });
    if (result.canceled || !result.assets?.[0]) return;
    const asset = result.assets[0];
    try {
      await sendImage(
        contactUsername,
        asset.uri,
        asset.fileName || `image_${Date.now()}.jpg`,
        asset.mimeType || 'image/jpeg'
      );
    } catch (err) {
      Alert.alert('Failed to send image', String(err));
    }
  };

  const safetyNumber =
    identity && contactRecord
      ? computeSafetyNumber(identity.ed25519Pub, contactRecord.ed25519Pub)
      : '—';

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.select({ ios: 'padding', android: undefined })}
    >
      <View style={styles.header}>
        <TouchableOpacity onPress={() => nav.back()} style={styles.backBtn}>
          <Ionicons name="chevron-back" size={24} color="#fff" />
        </TouchableOpacity>
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>
            {contactRecord?.verified ? '🛡 ' : ''}
            {contactRecord?.displayName || contactUsername}
          </Text>
          <Text
            style={[
              styles.transportPill,
              activeTransport ? styles.transportOnline : styles.transportOffline,
            ]}
          >
            {activeTransport
              ? `${TRANSPORT_LABEL[activeTransport]} · E2EE`
              : 'Offline · Queued in outbox'}
          </Text>
        </View>
        <TouchableOpacity
          onPress={() => setVerifyModalOpen(true)}
          style={styles.verifyBtn}
        >
          <Ionicons
            name={contactRecord?.verified ? 'shield-checkmark' : 'shield-outline'}
            size={22}
            color={contactRecord?.verified ? '#30d158' : '#aaa'}
          />
        </TouchableOpacity>
      </View>

      <FlatList
        data={messages}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <MessageBubble
            message={item.kind === 'media' ? `📷 ${item.body}` : item.body}
            sender={item.isLocal}
            timestamp={new Date(item.timestamp).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
            status={item.status}
            transport={item.transportUsed}
            imageUri={item.mediaId ? mediaUris[item.mediaId] ?? null : null}
            kind={item.kind}
          />
        )}
        contentContainerStyle={{ padding: 12 }}
        inverted
        ListEmptyComponent={
          <Text style={styles.empty}>
            Messages are encrypted with X25519 + XChaCha20-Poly1305 and signed with Ed25519.
          </Text>
        }
      />

      {canSendManualSms ? (
        <View style={styles.smsBar}>
          <Text style={styles.smsBarText}>
            Offline · Emergency SMS ready ({contactRecord?.phoneNumber})
          </Text>
          <TouchableOpacity
            onPress={() => void handleSendViaSms()}
            style={[styles.smsSendBtn, !draft.trim() && styles.sendBtnDisabled]}
            disabled={!draft.trim()}
          >
            <Text style={styles.smsSendText}>
              {draft.trim() ? `Send SMS (${draftSegments} seg)` : 'Send SMS'}
            </Text>
          </TouchableOpacity>
        </View>
      ) : null}

      <View style={styles.inputRow}>
        <TouchableOpacity onPress={() => void handlePickImage()} style={styles.attachBtn}>
          <Ionicons name="image-outline" size={24} color="#0a84ff" />
        </TouchableOpacity>
        <TouchableOpacity onPress={handleLocationMenu} style={styles.attachBtn}>
          <Ionicons name="location-outline" size={24} color="#30d158" />
        </TouchableOpacity>
        <TextInput
          value={draft}
          onChangeText={setDraft}
          placeholder={activeTransport ? 'Type a message...' : 'Message (queues offline)...'}
          placeholderTextColor="#888"
          style={styles.input}
          onSubmitEditing={() => void handleSend()}
          returnKeyType="send"
        />
        <TouchableOpacity
          onPress={() => void handleSend()}
          style={[styles.sendBtn, !draft.trim() && styles.sendBtnDisabled]}
          disabled={!draft.trim()}
        >
          <Ionicons name="send" size={18} color="#fff" />
        </TouchableOpacity>
      </View>

      <Modal visible={verifyModalOpen} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={styles.modalBox}>
            <Text style={styles.modalTitle}>Safety Number</Text>
            <Text style={styles.modalSub}>
              Compare this fingerprint with @{contactUsername} in person (or via another trusted channel) to rule out MITM attacks.
            </Text>
            <Text style={styles.fingerprint} selectable>
              {safetyNumber}
            </Text>
            <Text style={[styles.modalSub, { marginTop: 14, marginBottom: 6 }]}>
              Emergency SMS Phone Number (F-Droid background SmsManager)
            </Text>
            <View style={styles.phoneRow}>
              <TextInput
                value={phoneDraft}
                onChangeText={setPhoneDraft}
                placeholder="+919876543210"
                placeholderTextColor="#777"
                style={styles.phoneInput}
                keyboardType="phone-pad"
              />
              <TouchableOpacity
                style={styles.savePhoneBtn}
                onPress={() => void handleSavePhone()}
              >
                <Text style={styles.savePhoneText}>Save</Text>
              </TouchableOpacity>
            </View>
            <View style={styles.modalButtons}>
              <TouchableOpacity
                style={styles.btnClose}
                onPress={() => setVerifyModalOpen(false)}
              >
                <Text style={styles.btnCloseText}>Close</Text>
              </TouchableOpacity>
              {contactRecord ? (
                <TouchableOpacity
                  style={styles.btnVerify}
                  onPress={async () => {
                    await verifyContact(contactUsername, !contactRecord.verified);
                    setContactRecord({ ...contactRecord, verified: !contactRecord.verified });
                    setVerifyModalOpen(false);
                  }}
                >
                  <Text style={styles.btnVerifyText}>
                    {contactRecord.verified ? 'Unmark Verified' : 'Mark Verified'}
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1c1c1e',
    paddingTop: Platform.OS === 'android' ? 40 : 52,
    paddingBottom: 12,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#2c2c2e',
  },
  backBtn: {
    padding: 4,
    marginRight: 8,
  },
  headerCenter: {
    flex: 1,
  },
  headerTitle: {
    color: '#fff',
    fontSize: 17,
    fontWeight: '700',
  },
  transportPill: {
    fontSize: 11,
    marginTop: 2,
    fontWeight: '600',
  },
  transportOnline: {
    color: '#30d158',
  },
  transportOffline: {
    color: '#ff9f0a',
  },
  verifyBtn: {
    padding: 6,
  },
  inputRow: {
    flexDirection: 'row',
    padding: 10,
    backgroundColor: '#1c1c1e',
    alignItems: 'center',
    borderTopWidth: 1,
    borderTopColor: '#2c2c2e',
  },
  attachBtn: {
    padding: 8,
    marginRight: 4,
  },
  input: {
    flex: 1,
    backgroundColor: '#2c2c2e',
    color: '#fff',
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginRight: 8,
    borderRadius: 20,
    fontSize: 15,
  },
  sendBtn: {
    backgroundColor: '#0a84ff',
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendBtnDisabled: {
    opacity: 0.4,
  },
  empty: {
    color: '#666',
    textAlign: 'center',
    marginTop: 20,
    paddingHorizontal: 20,
    fontSize: 13,
    lineHeight: 18,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: '#000000bb',
    justifyContent: 'center',
    padding: 20,
  },
  modalBox: {
    backgroundColor: '#1e1e1e',
    borderRadius: 14,
    padding: 20,
  },
  modalTitle: {
    color: '#fff',
    fontSize: 19,
    fontWeight: '700',
    marginBottom: 8,
  },
  modalSub: {
    color: '#aaa',
    fontSize: 13,
    lineHeight: 18,
    marginBottom: 14,
  },
  fingerprint: {
    color: '#0a84ff',
    fontSize: 15,
    fontFamily: 'SpaceMono',
    backgroundColor: '#121212',
    padding: 14,
    borderRadius: 10,
    textAlign: 'center',
    lineHeight: 24,
  },
  modalButtons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: 16,
    gap: 10,
  },
  btnClose: {
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  btnCloseText: {
    color: '#aaa',
    fontWeight: '600',
  },
  btnVerify: {
    backgroundColor: '#30d158',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 8,
  },
  btnVerifyText: {
    color: '#000',
    fontWeight: '700',
  },
  smsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#ff9f0a22',
    borderTopWidth: 1,
    borderTopColor: '#ff9f0a66',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  smsBarText: {
    color: '#ff9f0a',
    fontSize: 11,
    fontWeight: '600',
    flex: 1,
    marginRight: 8,
  },
  smsSendBtn: {
    backgroundColor: '#ff9f0a',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  smsSendText: {
    color: '#000',
    fontWeight: '700',
    fontSize: 11,
  },
  phoneRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  phoneInput: {
    flex: 1,
    backgroundColor: '#121212',
    borderColor: '#3a3a3c',
    borderWidth: 1,
    borderRadius: 8,
    color: '#fff',
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  savePhoneBtn: {
    backgroundColor: '#0a84ff',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 8,
  },
  savePhoneText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 13,
  },
});
