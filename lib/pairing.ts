// File: lib/pairing.ts
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { utf8ToBytes } from '@noble/hashes/utils';
import { base64ToBytes, bytesToBase64, type LocalIdentity } from './crypto';
import { PROTOCOL_VERSION } from './protocol';

export interface PairingCard {
  v: 1;
  username: string;
  ed25519Pub: string;
  x25519Pub: string;
  phoneNumber?: string;
  btAddress?: string;
  wifiDirectAddress?: string;
  ts: number;
  sig: string;
}

export interface PairingCardExtras {
  phoneNumber?: string;
  btAddress?: string;
  wifiDirectAddress?: string;
}

function canonicalPairingDigest(card: Omit<PairingCard, 'sig'>): Uint8Array {
  const canonical = JSON.stringify({
    v: card.v,
    username: card.username.trim().toLowerCase(),
    ed25519Pub: card.ed25519Pub,
    x25519Pub: card.x25519Pub,
    phoneNumber: card.phoneNumber ?? null,
    btAddress: card.btAddress ?? null,
    wifiDirectAddress: card.wifiDirectAddress ?? null,
    ts: card.ts,
  });
  return sha256(utf8ToBytes(`chatite-pair-v1|${canonical}`));
}

/**
 * Builds a compact, Ed25519-signed pairing card suitable for NFC ISO-DEP HCE transfer
 * (or offline out-of-band paste). Verifies identity authenticity without a server.
 */
export function createSignedPairingCard(
  identity: LocalIdentity,
  extra: PairingCardExtras = {},
  ts = Date.now()
): PairingCard {
  const unsigned: Omit<PairingCard, 'sig'> = {
    v: PROTOCOL_VERSION,
    username: identity.username.trim().toLowerCase(),
    ed25519Pub: identity.ed25519Pub,
    x25519Pub: identity.x25519Pub,
    ...(extra.phoneNumber ? { phoneNumber: extra.phoneNumber.trim() } : {}),
    ...(extra.btAddress ? { btAddress: extra.btAddress.trim() } : {}),
    ...(extra.wifiDirectAddress ? { wifiDirectAddress: extra.wifiDirectAddress.trim() } : {}),
    ts,
  };

  const digest = canonicalPairingDigest(unsigned);
  const sig = ed25519.sign(digest, base64ToBytes(identity.ed25519Priv));

  return {
    ...unsigned,
    sig: bytesToBase64(sig),
  };
}

export function serializePairingCard(card: PairingCard): string {
  return JSON.stringify(card);
}

/**
 * Parses and cryptographically verifies a PairingCard against its embedded Ed25519 public key.
 * Throws on malformed schema or tampered fields.
 */
export function verifyPairingCard(raw: string | PairingCard): PairingCard {
  const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid pairing card: expected JSON object');
  }

  const c = parsed as Record<string, unknown>;
  if (
    c.v !== 1 ||
    typeof c.username !== 'string' ||
    !c.username.trim() ||
    typeof c.ed25519Pub !== 'string' ||
    typeof c.x25519Pub !== 'string' ||
    typeof c.ts !== 'number' ||
    typeof c.sig !== 'string'
  ) {
    throw new Error('Invalid pairing card: missing required fields');
  }

  const unsigned: Omit<PairingCard, 'sig'> = {
    v: 1,
    username: c.username.trim().toLowerCase(),
    ed25519Pub: c.ed25519Pub,
    x25519Pub: c.x25519Pub,
    ...(typeof c.phoneNumber === 'string' && c.phoneNumber.trim()
      ? { phoneNumber: c.phoneNumber.trim() }
      : {}),
    ...(typeof c.btAddress === 'string' && c.btAddress.trim()
      ? { btAddress: c.btAddress.trim() }
      : {}),
    ...(typeof c.wifiDirectAddress === 'string' && c.wifiDirectAddress.trim()
      ? { wifiDirectAddress: c.wifiDirectAddress.trim() }
      : {}),
    ts: c.ts,
  };

  let pubBytes: Uint8Array;
  let sigBytes: Uint8Array;
  try {
    pubBytes = base64ToBytes(unsigned.ed25519Pub);
    sigBytes = base64ToBytes(c.sig);
    if (pubBytes.byteLength !== 32 || sigBytes.byteLength !== 64) {
      throw new Error('Invalid key/signature size');
    }
  } catch {
    throw new Error('Invalid pairing card: malformed base64 key or signature');
  }

  const digest = canonicalPairingDigest(unsigned);
  const valid = ed25519.verify(sigBytes, digest, pubBytes);
  if (!valid) {
    throw new Error('Invalid pairing card: Ed25519 signature verification failed');
  }

  return {
    ...unsigned,
    sig: c.sig,
  };
}
