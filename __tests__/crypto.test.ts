// File: __tests__/crypto.test.ts
import {
  base64ToBytes,
  bytesToBase64,
  computeSafetyNumber,
  decryptEnvelope,
  decryptMediaChunks,
  encryptEnvelope,
  encryptMediaBytes,
  generateIdentity,
  loadLocalIdentityKeys,
  saveLocalIdentityKeys,
  signControlEnvelope,
  toPublicKeyBundle,
  verifyControlEnvelope,
} from '../lib/crypto';
import { PROTOCOL_VERSION, DEFAULT_TTL_SECONDS } from '../lib/protocol';

describe('E2EE crypto module', () => {
  const alice = generateIdentity('Alice');
  const bob = generateIdentity('Bob');
  const mallory = generateIdentity('Mallory');

  test('base64 roundtrip preserves arbitrary binary bytes', () => {
    const sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255, 42, 99]);
    expect(base64ToBytes(bytesToBase64(sample))).toEqual(sample);
  });

  test('generates lowercase username and valid key sizes', () => {
    expect(alice.username).toBe('alice');
    expect(base64ToBytes(alice.ed25519Pub)).toHaveLength(32);
    expect(base64ToBytes(alice.x25519Pub)).toHaveLength(32);
  });

  test('SecureStore helper persists and restores identity keys', async () => {
    const backing = new Map<string, string>();
    const store = {
      getItemAsync: async (k: string) => backing.get(k) ?? null,
      setItemAsync: async (k: string, v: string) => {
        backing.set(k, v);
      },
      deleteItemAsync: async (k: string) => {
        backing.delete(k);
      },
    };
    await saveLocalIdentityKeys(alice, store);
    const loaded = await loadLocalIdentityKeys(store);
    expect(loaded).toEqual(alice);
  });

  test('offline E2EE encrypt and decrypt succeeds across different identities', () => {
    const env = encryptEnvelope({
      sender: alice,
      recipient: toPublicKeyBundle(bob),
      payload: { text: 'Meet offline over Wi-Fi Direct!' },
    });

    const decrypted = decryptEnvelope(env, bob, toPublicKeyBundle(alice));
    expect(decrypted.text).toBe('Meet offline over Wi-Fi Direct!');
  });

  test('rejects tampered ciphertext', () => {
    const env = encryptEnvelope({
      sender: alice,
      recipient: toPublicKeyBundle(bob),
      payload: { text: 'secret' },
    });
    const ct = base64ToBytes(env.ciphertext!);
    ct[0] ^= 0xff;
    const tampered = { ...env, ciphertext: bytesToBase64(ct) };
    expect(() => decryptEnvelope(tampered, bob, toPublicKeyBundle(alice))).toThrow();
  });

  test('rejects tampered AAD metadata (timestamp)', () => {
    const env = encryptEnvelope({
      sender: alice,
      recipient: toPublicKeyBundle(bob),
      payload: { text: 'secret' },
    });
    const tampered = { ...env, ts: env.ts + 1000 };
    expect(() => decryptEnvelope(tampered, bob, toPublicKeyBundle(alice))).toThrow();
  });

  test('rejects wrong recipient and wrong sender signature', () => {
    const env = encryptEnvelope({
      sender: alice,
      recipient: toPublicKeyBundle(bob),
      payload: { text: 'for bob only' },
    });
    expect(() => decryptEnvelope(env, mallory, toPublicKeyBundle(alice))).toThrow();
    expect(() => decryptEnvelope(env, bob, toPublicKeyBundle(mallory))).toThrow();
  });

  test('safety number is symmetric and deterministic', () => {
    const s1 = computeSafetyNumber(alice.ed25519Pub, bob.ed25519Pub);
    const s2 = computeSafetyNumber(bob.ed25519Pub, alice.ed25519Pub);
    expect(s1).toBe(s2);
    expect(s1.split(' ')).toHaveLength(12);
    expect(computeSafetyNumber(alice.ed25519Pub, mallory.ed25519Pub)).not.toBe(s1);
  });

  test('control envelope signing and verification detects forgery', () => {
    const signed = signControlEnvelope(
      {
        v: PROTOCOL_VERSION,
        type: 'ack',
        id: 'ack-1',
        from: bob.username,
        to: alice.username,
        ts: Date.now(),
        ttl: DEFAULT_TTL_SECONDS,
        hop: 0,
        ackFor: 'msg-1',
      },
      bob.ed25519Priv
    );

    expect(verifyControlEnvelope(signed, bob.ed25519Pub)).toBe(true);
    expect(verifyControlEnvelope(signed, mallory.ed25519Pub)).toBe(false);
    expect(verifyControlEnvelope({ ...signed, ackFor: 'msg-2' }, bob.ed25519Pub)).toBe(false);
  });

  test('chunked media encrypt/decrypt handles multi-chunk payloads and detects tampering', () => {
    const original = new Uint8Array(25000);
    for (let i = 0; i < original.length; i++) {
      original[i] = (i * 37) & 0xff;
    }

    const encrypted = encryptMediaBytes(original, 8192);
    expect(encrypted.chunks.length).toBe(4);

    // Shuffle chunks to verify out-of-order reassembly
    const shuffled = [...encrypted.chunks].reverse();
    const restored = decryptMediaChunks(shuffled, encrypted.mediaKeyB64, encrypted.sha256);
    expect(restored).toEqual(original);

    // Tamper SHA-256 expectation
    expect(() =>
      decryptMediaChunks(encrypted.chunks, encrypted.mediaKeyB64, '0'.repeat(64))
    ).toThrow(/SHA-256 mismatch/);
  });
});
