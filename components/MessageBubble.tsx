// File: components/MessageBubble.tsx
import React from 'react';
import { View, Text, StyleSheet, Image, TouchableOpacity, Linking } from 'react-native';
import type { LocationPayload, MessageKind, MessageStatus, TransportKind } from '../lib/protocol';

interface MessageBubbleProps {
  message: string;
  sender: boolean;
  timestamp?: string;
  status?: MessageStatus;
  transport?: TransportKind | null;
  imageUri?: string | null;
  kind?: MessageKind;
}

const TRANSPORT_LABELS: Record<TransportKind, string> = {
  wifi_direct: 'Wi-Fi Direct',
  internet: 'Internet',
  bluetooth: 'Bluetooth',
  sms: 'SMS',
};

function statusSymbol(status?: MessageStatus): string {
  switch (status) {
    case 'queued':
      return '⏳';
    case 'sent':
      return '✓';
    case 'delivered':
      return '✓✓';
    case 'failed':
      return '!';
    default:
      return '';
  }
}

function parseLocation(raw: string): LocationPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LocationPayload>;
    if (typeof parsed.lat === 'number' && typeof parsed.lon === 'number') {
      return parsed as LocationPayload;
    }
  } catch {
    // ignore
  }
  return null;
}

export default function MessageBubble({
  message,
  sender,
  timestamp,
  status,
  transport,
  imageUri,
  kind,
}: MessageBubbleProps) {
  const location = kind === 'location' ? parseLocation(message) : null;
  const isSos = Boolean(location?.sos);

  const openGeoUri = (loc: LocationPayload) => {
    const url = `geo:${loc.lat},${loc.lon}?q=${loc.lat},${loc.lon}`;
    void Linking.openURL(url);
  };

  return (
    <View style={[styles.bubbleContainer, sender ? styles.right : styles.left]}>
      <View
        style={[
          styles.bubble,
          sender ? styles.bubbleRight : styles.bubbleLeft,
          isSos && styles.bubbleSos,
        ]}
      >
        {imageUri ? (
          <Image source={{ uri: imageUri }} style={styles.image} resizeMode="cover" />
        ) : null}

        {location ? (
          <TouchableOpacity onPress={() => openGeoUri(location)} activeOpacity={0.8}>
            <Text style={styles.locTitle}>
              {isSos ? '🆘 EMERGENCY SOS PIN' : '📍 Shared Location'}
            </Text>
            {location.label ? <Text style={styles.message}>{location.label}</Text> : null}
            <Text style={styles.locCoords}>
              {location.lat.toFixed(5)}, {location.lon.toFixed(5)}
              {location.accuracyMeters ? ` (±${Math.round(location.accuracyMeters)}m)` : ''}
            </Text>
            <Text style={styles.locLink}>Tap to open in Maps (geo:)</Text>
          </TouchableOpacity>
        ) : (
          <Text style={styles.message}>{message}</Text>
        )}

        <View style={styles.metaRow}>
          {transport ? (
            <Text style={styles.metaText}>{TRANSPORT_LABELS[transport]}</Text>
          ) : null}
          {timestamp ? <Text style={styles.metaText}>{timestamp}</Text> : null}
          {sender && status ? (
            <Text style={styles.statusText}>{statusSymbol(status)}</Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bubbleContainer: {
    marginVertical: 5,
    maxWidth: '80%',
  },
  left: {
    alignSelf: 'flex-start',
  },
  right: {
    alignSelf: 'flex-end',
  },
  bubble: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
  },
  bubbleLeft: {
    backgroundColor: '#2c2c2e',
    borderBottomLeftRadius: 2,
  },
  bubbleRight: {
    backgroundColor: '#0a84ff',
    borderBottomRightRadius: 2,
  },
  bubbleSos: {
    backgroundColor: '#c62828',
    borderWidth: 1,
    borderColor: '#ff6e6e',
  },
  image: {
    width: 220,
    height: 180,
    borderRadius: 10,
    marginBottom: 6,
    backgroundColor: '#1c1c1e',
  },
  locTitle: {
    color: '#fff',
    fontWeight: '700',
    fontSize: 13,
    marginBottom: 2,
  },
  locCoords: {
    color: 'rgba(255,255,255,0.9)',
    fontSize: 12,
    fontFamily: 'SpaceMono',
    marginTop: 2,
  },
  locLink: {
    color: 'rgba(255,255,255,0.75)',
    fontSize: 11,
    textDecorationLine: 'underline',
    marginTop: 4,
  },
  message: {
    color: '#fff',
    fontSize: 15,
    lineHeight: 20,
  },
  metaRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    marginTop: 4,
    gap: 6,
  },
  metaText: {
    color: 'rgba(255,255,255,0.7)',
    fontSize: 10,
  },
  statusText: {
    color: '#fff',
    fontSize: 11,
    fontWeight: '600',
  },
});
