// File: lib/smsCodec.ts
import { base64ToBytes, bytesToBase64 } from './crypto';
import { DEFAULT_TTL_SECONDS, PROTOCOL_VERSION, type WireEnvelope } from './protocol';

export const SMS_PREFIX = 'CE1:';
export const SMS_MAX_SEGMENTS = 6;
const SMS_CODEC_VERSION = 0x01;
const TYPE_MSG = 0x01;
const TYPE_ACK = 0x02;
const TYPE_LOC = 0x03;
const FLAG_ID_UUID = 0x80;
const FLAG_ACK_UUID = 0x40;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isChatiteSms(text: string): boolean {
  return text.trim().startsWith(SMS_PREFIX);
}

/**
 * Estimates GSM-7 segment count for a strictly ASCII payload.
 * Single GSM-7 SMS fits 160 chars; concatenated segments fit 153 chars each.
 */
export function estimateSmsSegments(encoded: string): number {
  const len = encoded.length;
  if (len <= 160) return 1;
  return Math.ceil(len / 153);
}

/**
 * Estimates GSM-7 SMS segments for a plaintext string once E2EE-encrypted and encoded.
 * Overhead: 4 ("CE1:") + ceil(4/3 * (2 + 16 + 6 + 1 + usernameLen + 32 + 24 + 64 + 16 + 24)).
 */
export function estimateSegmentsForPlaintext(text: string, senderUsername = 'user'): number {
  const plainBytes = textEncoder.encode(text).byteLength;
  const senderLen = textEncoder.encode(senderUsername).byteLength;
  // JSON wrapper `{"text":"..."}` (~11 bytes) + Poly1305 tag (16 bytes) + binary headers (145 + senderLen)
  const rawBytes = 145 + senderLen + plainBytes + 27;
  const encodedLen = SMS_PREFIX.length + Math.ceil((rawBytes * 4) / 3);
  return estimateSmsSegments('A'.repeat(encodedLen));
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlToBytes(str: string): Uint8Array {
  let standard = str.replace(/-/g, '+').replace(/_/g, '/');
  const mod = standard.length % 4;
  if (mod === 2) standard += '==';
  else if (mod === 3) standard += '=';
  else if (mod === 1) throw new Error('Invalid base64url payload length');
  return base64ToBytes(standard);
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToUuid(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function writeTimestamp6(ts: number): Uint8Array {
  const out = new Uint8Array(6);
  let remaining = Math.floor(ts);
  for (let i = 5; i >= 0; i--) {
    out[i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
  return out;
}

function readTimestamp6(bytes: Uint8Array, offset: number): number {
  let value = 0;
  for (let i = 0; i < 6; i++) {
    value = value * 256 + bytes[offset + i];
  }
  return value;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/**
 * Encodes an E2EE text `msg` or signed `ack` WireEnvelope into a compact GSM-7 ASCII
 * string prefixed with `CE1:`. Throws on media/control envelopes unsuitable for SMS.
 */
export function encodeSmsEnvelope(envelope: WireEnvelope): string {
  const isTextMsg = envelope.type === 'msg' && (envelope.kind ?? 'text') === 'text';
  const isLocMsg = envelope.type === 'msg' && envelope.kind === 'location';
  const isAck = envelope.type === 'ack';

  if (!isTextMsg && !isLocMsg && !isAck) {
    throw new Error(`SMS transport only supports text/location 'msg' and 'ack' envelopes (got '${envelope.type}')`);
  }

  let flags = isTextMsg ? TYPE_MSG : isLocMsg ? TYPE_LOC : TYPE_ACK;
  const parts: Uint8Array[] = [];

  const headerPlaceholder = new Uint8Array(2);
  headerPlaceholder[0] = SMS_CODEC_VERSION;
  parts.push(headerPlaceholder);

  // id
  if (UUID_REGEX.test(envelope.id)) {
    flags |= FLAG_ID_UUID;
    parts.push(uuidToBytes(envelope.id));
  } else {
    const idBytes = textEncoder.encode(envelope.id);
    if (idBytes.byteLength === 0 || idBytes.byteLength > 255) {
      throw new Error('Envelope id length out of bounds for SMS');
    }
    parts.push(new Uint8Array([idBytes.byteLength]), idBytes);
  }

  // timestamp (6 bytes big-endian ms)
  parts.push(writeTimestamp6(envelope.ts));

  // from username
  const fromBytes = textEncoder.encode(envelope.from.toLowerCase());
  if (fromBytes.byteLength === 0 || fromBytes.byteLength > 255) {
    throw new Error('Sender username length out of bounds for SMS');
  }
  parts.push(new Uint8Array([fromBytes.byteLength]), fromBytes);

  if (isTextMsg || isLocMsg) {
    if (!envelope.ephemeralPub || !envelope.nonce || !envelope.ciphertext || !envelope.sig) {
      throw new Error('Encrypted message envelope missing required fields for SMS');
    }
    const eph = base64ToBytes(envelope.ephemeralPub);
    const nonce = base64ToBytes(envelope.nonce);
    const sig = base64ToBytes(envelope.sig);
    const ct = base64ToBytes(envelope.ciphertext);
    if (eph.byteLength !== 32 || nonce.byteLength !== 24 || sig.byteLength !== 64) {
      throw new Error('Unexpected crypto field size in SMS message envelope');
    }
    parts.push(eph, nonce, sig, ct);
  } else {
    if (!envelope.ackFor || !envelope.sig) {
      throw new Error('ACK envelope missing ackFor or sig for SMS');
    }
    if (UUID_REGEX.test(envelope.ackFor)) {
      flags |= FLAG_ACK_UUID;
      parts.push(uuidToBytes(envelope.ackFor));
    } else {
      const ackBytes = textEncoder.encode(envelope.ackFor);
      if (ackBytes.byteLength === 0 || ackBytes.byteLength > 255) {
        throw new Error('ackFor length out of bounds for SMS');
      }
      parts.push(new Uint8Array([ackBytes.byteLength]), ackBytes);
    }
    const sig = base64ToBytes(envelope.sig);
    if (sig.byteLength !== 64) {
      throw new Error('Unexpected signature size in SMS ACK envelope');
    }
    parts.push(sig);
  }

  headerPlaceholder[1] = flags;
  const packed = concat(parts);
  const encoded = `${SMS_PREFIX}${bytesToBase64Url(packed)}`;

  const segments = estimateSmsSegments(encoded);
  if (segments > SMS_MAX_SEGMENTS) {
    throw new Error(
      `Encrypted SMS too large (${segments} segments; max ${SMS_MAX_SEGMENTS}). Shorten message or wait for Wi-Fi/Bluetooth.`
    );
  }

  return encoded;
}

/**
 * Decodes a compact `CE1:` GSM-7 ASCII SMS string back into a full WireEnvelope
 * so standard Ed25519 signature verification and X25519/XChaCha20-Poly1305 decryption
 * work identically to all other transports.
 */
export function decodeSmsEnvelope(text: string, localUsername: string): WireEnvelope {
  const compact = text.replace(/\s+/g, '');
  if (!compact.startsWith(SMS_PREFIX)) {
    throw new Error('Not a chat-itE SMS payload (missing CE1: prefix)');
  }

  const b64 = compact.slice(SMS_PREFIX.length);
  if (!b64) {
    throw new Error('Empty chat-itE SMS payload');
  }

  const raw = base64UrlToBytes(b64);
  if (raw.byteLength < 10) {
    throw new Error('Truncated chat-itE SMS payload');
  }

  const version = raw[0];
  if (version !== SMS_CODEC_VERSION) {
    throw new Error(`Unsupported SMS codec version: ${version}`);
  }

  const flags = raw[1];
  const typeCode = flags & 0x0f;
  const idIsUuid = (flags & FLAG_ID_UUID) !== 0;
  const ackIsUuid = (flags & FLAG_ACK_UUID) !== 0;
  let offset = 2;

  const ensureBytes = (count: number) => {
    if (offset + count > raw.byteLength) {
      throw new Error('Truncated chat-itE SMS payload');
    }
  };

  // id
  let id: string;
  if (idIsUuid) {
    ensureBytes(16);
    id = bytesToUuid(raw.subarray(offset, offset + 16));
    offset += 16;
  } else {
    ensureBytes(1);
    const idLen = raw[offset++];
    ensureBytes(idLen);
    id = textDecoder.decode(raw.subarray(offset, offset + idLen));
    offset += idLen;
  }

  // timestamp
  ensureBytes(6);
  const ts = readTimestamp6(raw, offset);
  offset += 6;

  // from
  ensureBytes(1);
  const fromLen = raw[offset++];
  ensureBytes(fromLen);
  const from = textDecoder.decode(raw.subarray(offset, offset + fromLen)).toLowerCase();
  offset += fromLen;

  const to = localUsername.trim().toLowerCase();

  if (typeCode === TYPE_MSG || typeCode === TYPE_LOC) {
    ensureBytes(32 + 24 + 64 + 1);
    const eph = raw.subarray(offset, offset + 32);
    offset += 32;
    const nonce = raw.subarray(offset, offset + 24);
    offset += 24;
    const sig = raw.subarray(offset, offset + 64);
    offset += 64;
    const ct = raw.subarray(offset);

    return {
      v: PROTOCOL_VERSION,
      type: 'msg',
      id,
      from,
      to,
      ts,
      ttl: DEFAULT_TTL_SECONDS,
      hop: 0,
      kind: typeCode === TYPE_LOC ? 'location' : 'text',
      ephemeralPub: bytesToBase64(eph),
      nonce: bytesToBase64(nonce),
      sig: bytesToBase64(sig),
      ciphertext: bytesToBase64(ct),
    };
  }

  if (typeCode === TYPE_ACK) {
    let ackFor: string;
    if (ackIsUuid) {
      ensureBytes(16);
      ackFor = bytesToUuid(raw.subarray(offset, offset + 16));
      offset += 16;
    } else {
      ensureBytes(1);
      const ackLen = raw[offset++];
      ensureBytes(ackLen);
      ackFor = textDecoder.decode(raw.subarray(offset, offset + ackLen));
      offset += ackLen;
    }

    ensureBytes(64);
    const sig = raw.subarray(offset, offset + 64);
    offset += 64;

    if (offset !== raw.byteLength) {
      throw new Error('Unexpected trailing bytes in SMS ACK payload');
    }

    return {
      v: PROTOCOL_VERSION,
      type: 'ack',
      id,
      from,
      to,
      ts,
      ttl: DEFAULT_TTL_SECONDS,
      hop: 0,
      ackFor,
      sig: bytesToBase64(sig),
    };
  }

  throw new Error(`Unsupported SMS envelope type code: ${typeCode}`);
}
