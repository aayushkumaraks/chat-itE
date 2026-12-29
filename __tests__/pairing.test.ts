/**
 * @jest-environment node
 */
// File: __tests__/pairing.test.ts
import { generateIdentity } from '../lib/crypto';
import { ChatDatabase } from '../lib/db';
import {
  createSignedPairingCard,
  serializePairingCard,
  verifyPairingCard,
} from '../lib/pairing';
import { createSqlJsExecutor } from './helpers/sqlJsExecutor';

describe('Signed NFC PairingCard', () => {
  const alice = generateIdentity('alice');
  const bob = generateIdentity('bob');

  test('creates, serializes compactly (< 450 bytes), and verifies Ed25519 signature', () => {
    const card = createSignedPairingCard(alice, {
      phoneNumber: '+919876543210',
      btAddress: 'AA:BB:CC:DD:EE:FF',
      wifiDirectAddress: '11:22:33:44:55:66',
    });

    const json = serializePairingCard(card);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThan(450);

    const verified = verifyPairingCard(json);
    expect(verified.username).toBe('alice');
    expect(verified.ed25519Pub).toBe(alice.ed25519Pub);
    expect(verified.x25519Pub).toBe(alice.x25519Pub);
    expect(verified.phoneNumber).toBe('+919876543210');
    expect(verified.btAddress).toBe('AA:BB:CC:DD:EE:FF');
  });

  test('rejects tampered username, phone number, or substituted public keys', () => {
    const card = createSignedPairingCard(alice, { phoneNumber: '+919876543210' });

    expect(() => verifyPairingCard({ ...card, username: 'eve' })).toThrow(/signature/i);
    expect(() => verifyPairingCard({ ...card, phoneNumber: '+910000000000' })).toThrow(/signature/i);
    expect(() => verifyPairingCard({ ...card, x25519Pub: bob.x25519Pub })).toThrow(/signature/i);
    expect(() => verifyPairingCard('{bad json')).toThrow();
    expect(() => verifyPairingCard({ v: 1 } as any)).toThrow(/missing required fields/);
  });

  test('persists verified NFC-paired contact into SQLite with phone & addresses', async () => {
    const handle = await createSqlJsExecutor();
    try {
      const db = new ChatDatabase(handle.executor);
      await db.init();
      const card = verifyPairingCard(
        serializePairingCard(
          createSignedPairingCard(alice, {
            phoneNumber: '+919876543210',
            btAddress: 'AA:BB:CC:DD:EE:FF',
          })
        )
      );

      await db.upsertContact({
        username: card.username,
        ed25519Pub: card.ed25519Pub,
        x25519Pub: card.x25519Pub,
        verified: true,
        phoneNumber: card.phoneNumber,
        btAddress: card.btAddress,
      });

      const saved = await db.getContact('alice');
      expect(saved?.verified).toBe(true);
      expect(saved?.phoneNumber).toBe('+919876543210');
      expect(saved?.btAddress).toBe('AA:BB:CC:DD:EE:FF');
    } finally {
      handle.close();
    }
  });
});
