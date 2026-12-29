// File: lib/crypto.ts
import { ed25519, x25519 } from '@noble/curves/ed25519';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, concatBytes, utf8ToBytes, bytesToUtf8 } from '@noble/hashes/utils';
import {
  DEFAULT_TTL_SECONDS,
  type DecryptedMessagePayload,
  type IdentityKeyBundle,
  type MessageKind,
  PROTOCOL_VERSION,
  type WireEnvelope,
} from './protocol';

export interface LocalIdentity extends IdentityKeyBundle {
  ed25519Priv: string; // base64
  x25519Priv: string;  // base64
}

export interface EncryptedMediaChunk {
  index: number;
  total: number;
  nonce: string;      // base64
  ciphertext: string; // base64
}

export interface EncryptedMediaResult {
  mediaKeyB64: string;
  sha256: string;
  chunks: EncryptedMediaChunk[];
}

export interface KeyValueStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

const SECURE_STORE_IDENTITY_KEY = 'chatite_local_identity_v1';
const INFO_E2EE = utf8ToBytes('chatite-e2ee-v1');
const INFO_MEDIA = utf8ToBytes('chatite-media-v1');
const INFO_CONTROL = utf8ToBytes('chatite-control-v1');

// ---- Pure-JS Base64 helpers (safe in Hermes, Web, and Node) ----
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(256);
B64_LOOKUP.fill(255);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let result = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const b = i + 1 < len ? bytes[i + 1] : 0;
    const c = i + 2 < len ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    result += B64_CHARS[(triple >> 18) & 63];
    result += B64_CHARS[(triple >> 12) & 63];
    result += i + 1 < len ? B64_CHARS[(triple >> 6) & 63] : '=';
    result += i + 2 < len ? B64_CHARS[triple & 63] : '=';
  }
  return result;
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0) {
    throw new Error('Invalid base64 string length');
  }
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;

  const outLen = (clean.length / 4) * 3 - padding;
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_LOOKUP[clean.charCodeAt(i)];
    const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)];
    const c2Char = clean.charCodeAt(i + 2);
    const c3Char = clean.charCodeAt(i + 3);
    const c2 = c2Char === 61 ? 0 : B64_LOOKUP[c2Char];
    const c3 = c3Char === 61 ? 0 : B64_LOOKUP[c3Char];

    if (c0 === 255 || c1 === 255 || c2 === 255 || c3 === 255) {
      throw new Error('Invalid base64 character');
    }

    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) out[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

// ---- CSPRNG (expo-crypto in RN, WebCrypto / Node crypto fallback) ----
export function getSecureRandomBytes(length: number): Uint8Array {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const expoCrypto = require('expo-crypto');
    if (expoCrypto && typeof expoCrypto.getRandomBytes === 'function') {
      return new Uint8Array(expoCrypto.getRandomBytes(length));
    }
  } catch {
    // Not running inside Expo RN runtime; fall through
  }

  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    const out = new Uint8Array(length);
    globalThis.crypto.getRandomValues(out);
    return out;
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nodeCrypto = require('crypto');
    if (nodeCrypto && typeof nodeCrypto.randomBytes === 'function') {
      return new Uint8Array(nodeCrypto.randomBytes(length));
    }
  } catch {
    // ignore
  }

  throw new Error('No cryptographically secure random byte generator available');
}

export function generateMessageId(): string {
  const bytes = getSecureRandomBytes(16);
  // Format as UUID v4
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---- Identity Generation & SecureStore Persistence ----
export function generateIdentity(username: string): LocalIdentity {
  const cleanUsername = username.trim().toLowerCase();
  if (!cleanUsername) {
    throw new Error('Username is required to generate identity');
  }

  const ed25519PrivBytes = getSecureRandomBytes(32);
  const ed25519PubBytes = ed25519.getPublicKey(ed25519PrivBytes);

  const x25519PrivBytes = getSecureRandomBytes(32);
  const x25519PubBytes = x25519.getPublicKey(x25519PrivBytes);

  return {
    username: cleanUsername,
    ed25519Pub: bytesToBase64(ed25519PubBytes),
    ed25519Priv: bytesToBase64(ed25519PrivBytes),
    x25519Pub: bytesToBase64(x25519PubBytes),
    x25519Priv: bytesToBase64(x25519PrivBytes),
  };
}

export function toPublicKeyBundle(identity: LocalIdentity): IdentityKeyBundle {
  return {
    username: identity.username,
    ed25519Pub: identity.ed25519Pub,
    x25519Pub: identity.x25519Pub,
  };
}

function getDefaultSecureStore(): KeyValueStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const SecureStore = require('expo-secure-store');
  return {
    getItemAsync: (key) => SecureStore.getItemAsync(key),
    setItemAsync: (key, value) => SecureStore.setItemAsync(key, value),
    deleteItemAsync: (key) => SecureStore.deleteItemAsync(key),
  };
}

export async function saveLocalIdentityKeys(
  identity: LocalIdentity,
  store?: KeyValueStore
): Promise<void> {
  const kv = store ?? getDefaultSecureStore();
  await kv.setItemAsync(SECURE_STORE_IDENTITY_KEY, JSON.stringify(identity));
}

export async function loadLocalIdentityKeys(
  store?: KeyValueStore
): Promise<LocalIdentity | null> {
  const kv = store ?? getDefaultSecureStore();
  const raw = await kv.getItemAsync(SECURE_STORE_IDENTITY_KEY);
  if (!raw) return null;
  return JSON.parse(raw) as LocalIdentity;
}

export async function clearLocalIdentityKeys(store?: KeyValueStore): Promise<void> {
  const kv = store ?? getDefaultSecureStore();
  await kv.deleteItemAsync(SECURE_STORE_IDENTITY_KEY);
}

// ---- Safety Number Fingerprint ----
export function computeSafetyNumber(pubA: string, pubB: string): string {
  const [first, second] = [pubA, pubB].sort();
  const digest = sha256(utf8ToBytes(`${first}|${second}`));
  // 12 groups of 5 digits derived from digest
  const groups: string[] = [];
  for (let i = 0; i < 12; i++) {
    const offset = (i * 2) % (digest.length - 1);
    const val = ((digest[offset] << 8) | digest[offset + 1]) + (digest[(offset + 7) % digest.length] << 16);
    groups.push(String(val % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}

// ---- Canonical AAD & Signatures ----
function buildMessageAad(params: {
  v: number;
  id: string;
  from: string;
  to: string;
  ts: number;
  kind: MessageKind;
}): Uint8Array {
  return utf8ToBytes(
    `${params.v}|${params.id}|${params.from}|${params.to}|${params.ts}|${params.kind}`
  );
}

function buildMessageSignDigest(
  aad: Uint8Array,
  ephPub: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array
): Uint8Array {
  return sha256(concatBytes(aad, ephPub, nonce, ciphertext));
}

function buildControlSignDigest(envelope: WireEnvelope): Uint8Array {
  const canonical = JSON.stringify({
    v: envelope.v,
    type: envelope.type,
    id: envelope.id,
    from: envelope.from,
    to: envelope.to,
    ts: envelope.ts,
    ackFor: envelope.ackFor ?? null,
    keyBundle: envelope.keyBundle ?? null,
    mediaChunk: envelope.mediaChunk
      ? {
          mediaId: envelope.mediaChunk.mediaId,
          index: envelope.mediaChunk.index,
          total: envelope.mediaChunk.total,
          nonce: envelope.mediaChunk.nonce,
          ciphertext: envelope.mediaChunk.ciphertext,
        }
      : null,
  });
  return sha256(concatBytes(INFO_CONTROL, utf8ToBytes(canonical)));
}

// ---- Offline-Capable Message E2EE (X25519 Eph + Static + HKDF + XChaCha20-Poly1305 + Ed25519) ----
export function encryptEnvelope(params: {
  sender: LocalIdentity;
  recipient: IdentityKeyBundle;
  payload: DecryptedMessagePayload;
  kind?: MessageKind;
  id?: string;
  ts?: number;
  ttl?: number;
}): WireEnvelope {
  const id = params.id ?? generateMessageId();
  const ts = params.ts ?? Date.now();
  const ttl = params.ttl ?? DEFAULT_TTL_SECONDS;
  const kind: MessageKind = params.kind ?? (params.payload.media ? 'media' : 'text');

  const senderX25519Priv = base64ToBytes(params.sender.x25519Priv);
  const senderEd25519Priv = base64ToBytes(params.sender.ed25519Priv);
  const recipientX25519Pub = base64ToBytes(params.recipient.x25519Pub);

  const ephPriv = getSecureRandomBytes(32);
  const ephPub = x25519.getPublicKey(ephPriv);

  const dh1 = x25519.getSharedSecret(ephPriv, recipientX25519Pub);
  const dh2 = x25519.getSharedSecret(senderX25519Priv, recipientX25519Pub);

  const key = hkdf(sha256, concatBytes(dh1, dh2), utf8ToBytes(id), INFO_E2EE, 32);
  const nonce = getSecureRandomBytes(24);
  const aad = buildMessageAad({
    v: PROTOCOL_VERSION,
    id,
    from: params.sender.username,
    to: params.recipient.username,
    ts,
    kind,
  });

  const plaintext = utf8ToBytes(JSON.stringify(params.payload));
  const cipher = xchacha20poly1305(key, nonce, aad);
  const ciphertext = cipher.encrypt(plaintext);

  const signDigest = buildMessageSignDigest(aad, ephPub, nonce, ciphertext);
  const sig = ed25519.sign(signDigest, senderEd25519Priv);

  return {
    v: PROTOCOL_VERSION,
    type: 'msg',
    id,
    from: params.sender.username,
    to: params.recipient.username,
    ts,
    ttl,
    hop: 0,
    kind,
    ephemeralPub: bytesToBase64(ephPub),
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
    sig: bytesToBase64(sig),
  };
}

export function decryptEnvelope(
  envelope: WireEnvelope,
  recipient: LocalIdentity,
  expectedSender: Pick<IdentityKeyBundle, 'ed25519Pub' | 'x25519Pub'>
): DecryptedMessagePayload {
  if (envelope.type !== 'msg') {
    throw new Error(`Expected 'msg' envelope, got '${envelope.type}'`);
  }
  if (!envelope.ephemeralPub || !envelope.nonce || !envelope.ciphertext || !envelope.sig) {
    throw new Error('Envelope is missing required cryptographic fields');
  }
  if (envelope.to !== recipient.username) {
    throw new Error(`Envelope recipient mismatch: expected ${recipient.username}, got ${envelope.to}`);
  }

  const kind: MessageKind = envelope.kind ?? 'text';
  const ephPub = base64ToBytes(envelope.ephemeralPub);
  const nonce = base64ToBytes(envelope.nonce);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  const sig = base64ToBytes(envelope.sig);
  const senderEd25519Pub = base64ToBytes(expectedSender.ed25519Pub);
  const senderX25519Pub = base64ToBytes(expectedSender.x25519Pub);
  const recipientX25519Priv = base64ToBytes(recipient.x25519Priv);

  const aad = buildMessageAad({
    v: envelope.v,
    id: envelope.id,
    from: envelope.from,
    to: envelope.to,
    ts: envelope.ts,
    kind,
  });

  // Verify Ed25519 signature BEFORE decrypting
  const signDigest = buildMessageSignDigest(aad, ephPub, nonce, ciphertext);
  const sigValid = ed25519.verify(sig, signDigest, senderEd25519Pub);
  if (!sigValid) {
    throw new Error('Invalid Ed25519 signature on message envelope');
  }

  const dh1 = x25519.getSharedSecret(recipientX25519Priv, ephPub);
  const dh2 = x25519.getSharedSecret(recipientX25519Priv, senderX25519Pub);
  const key = hkdf(sha256, concatBytes(dh1, dh2), utf8ToBytes(envelope.id), INFO_E2EE, 32);

  const cipher = xchacha20poly1305(key, nonce, aad);
  const plaintext = cipher.decrypt(ciphertext);
  return JSON.parse(bytesToUtf8(plaintext)) as DecryptedMessagePayload;
}

// ---- Control Envelope Signing (ack, key_bundle, media_chunk) ----
export function signControlEnvelope(
  envelope: WireEnvelope,
  senderEd25519PrivB64: string
): WireEnvelope {
  const digest = buildControlSignDigest(envelope);
  const sig = ed25519.sign(digest, base64ToBytes(senderEd25519PrivB64));
  return {
    ...envelope,
    sig: bytesToBase64(sig),
  };
}

export function verifyControlEnvelope(
  envelope: WireEnvelope,
  senderEd25519PubB64: string
): boolean {
  if (!envelope.sig) return false;
  try {
    const digest = buildControlSignDigest(envelope);
    return ed25519.verify(
      base64ToBytes(envelope.sig),
      digest,
      base64ToBytes(senderEd25519PubB64)
    );
  } catch {
    return false;
  }
}

// ---- Chunked Media Encryption (XChaCha20-Poly1305 + HKDF per chunk + SHA-256) ----
function chunkIndexToBytes(index: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, index, false);
  return buf;
}

export function encryptMediaBytes(
  bytes: Uint8Array,
  chunkSize: number = 65536
): EncryptedMediaResult {
  if (chunkSize <= 0) {
    throw new Error('chunkSize must be positive');
  }

  const mediaKey = getSecureRandomBytes(32);
  const overallHash = bytesToHex(sha256(bytes));
  const total = Math.max(1, Math.ceil(bytes.byteLength / chunkSize));
  const chunks: EncryptedMediaChunk[] = [];

  for (let index = 0; index < total; index++) {
    const start = index * chunkSize;
    const end = Math.min(bytes.byteLength, start + chunkSize);
    const slice = bytes.subarray(start, end);
    const salt = chunkIndexToBytes(index);
    const chunkKey = hkdf(sha256, mediaKey, salt, INFO_MEDIA, 32);
    const nonce = getSecureRandomBytes(24);
    const ciphertext = xchacha20poly1305(chunkKey, nonce, salt).encrypt(slice);

    chunks.push({
      index,
      total,
      nonce: bytesToBase64(nonce),
      ciphertext: bytesToBase64(ciphertext),
    });
  }

  return {
    mediaKeyB64: bytesToBase64(mediaKey),
    sha256: overallHash,
    chunks,
  };
}

export function decryptMediaChunks(
  chunks: EncryptedMediaChunk[],
  mediaKeyB64: string,
  expectedSha256: string
): Uint8Array {
  if (chunks.length === 0) {
    throw new Error('No media chunks provided');
  }

  const sorted = [...chunks].sort((a, b) => a.index - b.index);
  const expectedTotal = sorted[0].total;
  if (sorted.length !== expectedTotal) {
    throw new Error(`Incomplete media chunks: expected ${expectedTotal}, got ${sorted.length}`);
  }

  const mediaKey = base64ToBytes(mediaKeyB64);
  const decryptedParts: Uint8Array[] = [];
  let totalLength = 0;

  for (let i = 0; i < sorted.length; i++) {
    const chunk = sorted[i];
    if (chunk.index !== i) {
      throw new Error(`Missing media chunk at index ${i}`);
    }
    const salt = chunkIndexToBytes(chunk.index);
    const chunkKey = hkdf(sha256, mediaKey, salt, INFO_MEDIA, 32);
    const nonce = base64ToBytes(chunk.nonce);
    const ciphertext = base64ToBytes(chunk.ciphertext);
    const plain = xchacha20poly1305(chunkKey, nonce, salt).decrypt(ciphertext);
    decryptedParts.push(plain);
    totalLength += plain.byteLength;
  }

  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of decryptedParts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }

  const actualHash = bytesToHex(sha256(combined));
  if (actualHash !== expectedSha256) {
    throw new Error(`Media SHA-256 mismatch: expected ${expectedSha256}, got ${actualHash}`);
  }

  return combined;
}
