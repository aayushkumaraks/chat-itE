// File: __tests__/smsCodec.test.ts
import {
  decryptEnvelope,
  encryptEnvelope,
  generateIdentity,
  signControlEnvelope,
  toPublicKeyBundle,
  verifyControlEnvelope,
} from '../lib/crypto';
import { DEFAULT_TTL_SECONDS, PROTOCOL_VERSION } from '../lib/protocol';
import {
  decodeSmsEnvelope,
  encodeSmsEnvelope,
  estimateSegmentsForPlaintext,
  estimateSmsSegments,
  isChatiteSms,
  SMS_PREFIX,
} from '../lib/smsCodec';

describe('Compact GSM-7 E2EE SMS codec', () => {
  const alice = generateIdentity('alice');
  const bob = generateIdentity('bob');

  test('roundtrips E2EE text msg envelope with full AAD and Ed25519 signature verification', () => {
    const env = encryptEnvelope({
      sender: alice,
      recipient: toPublicKeyBundle(bob),
      payload: { text: 'SOS at basecamp' },
    });

    const encoded = encodeSmsEnvelope(env);
    expect(isChatiteSms(encoded)).toBe(true);
    expect(encoded.startsWith(SMS_PREFIX)).toBe(true);
    // Strictly GSM-7 safe URL-safe Base64 ASCII characters after prefix
    expect(encoded.slice(SMS_PREFIX.length)).toMatch(/^[A-Za-z0-9\-_]+$/);

    const decoded = decodeSmsEnvelope(encoded, 'bob');
    const decrypted = decryptEnvelope(decoded, bob, toPublicKeyBundle(alice));
    expect(decrypted.text).toBe('SOS at basecamp');
    expect(decoded.id).toBe(env.id);
    expect(decoded.ts).toBe(env.ts);
    expect(decoded.from).toBe('alice');
    expect(decoded.to).toBe('bob');
  });

  test('roundtrips signed ACK envelope in 1-2 GSM-7 SMS segments', () => {
    const ack = signControlEnvelope(
      {
        v: PROTOCOL_VERSION,
        type: 'ack',
        id: '11111111-2222-4333-8444-555555555555',
        from: bob.username,
        to: alice.username,
        ts: Date.now(),
        ttl: DEFAULT_TTL_SECONDS,
        hop: 0,
        ackFor: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      },
      bob.ed25519Priv
    );

    const encoded = encodeSmsEnvelope(ack);
    expect(estimateSmsSegments(encoded)).toBeLessThanOrEqual(2);

    const decoded = decodeSmsEnvelope(encoded, alice.username);
    expect(decoded.type).toBe('ack');
    expect(decoded.ackFor).toBe(ack.ackFor);
    expect(verifyControlEnvelope(decoded, bob.ed25519Pub)).toBe(true);
  });

  test('supports non-UUID string IDs', () => {
    const ack = signControlEnvelope(
      {
        v: PROTOCOL_VERSION,
        type: 'ack',
        id: 'custom-ack-42',
        from: bob.username,
        to: alice.username,
        ts: 1700000000123,
        ttl: DEFAULT_TTL_SECONDS,
        hop: 0,
        ackFor: 'custom-msg-7',
      },
      bob.ed25519Priv
    );

    const encoded = encodeSmsEnvelope(ack);
    const decoded = decodeSmsEnvelope(encoded, 'alice');
    expect(decoded.id).toBe('custom-ack-42');
    expect(decoded.ackFor).toBe('custom-msg-7');
    expect(verifyControlEnvelope(decoded, bob.ed25519Pub)).toBe(true);
  });

  test('rejects media/unsupported envelopes and oversized SMS payloads', () => {
    expect(() =>
      encodeSmsEnvelope({
        v: PROTOCOL_VERSION,
        type: 'msg',
        id: 'm1',
        from: 'alice',
        to: 'bob',
        ts: Date.now(),
        ttl: DEFAULT_TTL_SECONDS,
        hop: 0,
        kind: 'media',
      })
    ).toThrow(/only supports text/);

    const huge = encryptEnvelope({
      sender: alice,
      recipient: toPublicKeyBundle(bob),
      payload: { text: 'X'.repeat(1200) },
    });
    expect(() => encodeSmsEnvelope(huge)).toThrow(/too large/);
  });

  test('ignores non-chatite SMS and rejects corrupted CE1: payloads', () => {
    expect(isChatiteSms('Your OTP is 123456')).toBe(false);
    expect(() => decodeSmsEnvelope('Your OTP is 123456', 'bob')).toThrow(/missing CE1:/);
    expect(() => decodeSmsEnvelope('CE1:AAAA', 'bob')).toThrow(/Truncated/);
  });

  test('estimates segments accurately relative to actual encoded length', () => {
    const text = 'Meeting at north gate 18:00';
    const env = encryptEnvelope({
      sender: alice,
      recipient: toPublicKeyBundle(bob),
      payload: { text },
    });
    const actualSegments = estimateSmsSegments(encodeSmsEnvelope(env));
    const estimated = estimateSegmentsForPlaintext(text, alice.username);
    expect(estimated).toBeGreaterThanOrEqual(actualSegments - 1);
    expect(estimated).toBeLessThanOrEqual(actualSegments + 1);
  });

  test('roundtrips E2EE location / SOS pin preserving kind=location and AAD', () => {
    const loc = {
      lat: 28.6139,
      lon: 77.2090,
      accuracyMeters: 8,
      sos: true,
      label: 'Need help',
      capturedAt: 1700000000000,
    };
    const env = encryptEnvelope({
      sender: alice,
      recipient: toPublicKeyBundle(bob),
      kind: 'location',
      payload: { text: 'SOS', location: loc },
    });

    const encoded = encodeSmsEnvelope(env);
    expect(isChatiteSms(encoded)).toBe(true);

    const decoded = decodeSmsEnvelope(encoded, 'bob');
    expect(decoded.kind).toBe('location');
    const decrypted = decryptEnvelope(decoded, bob, toPublicKeyBundle(alice));
    expect(decrypted.location).toEqual(loc);
  });
});
