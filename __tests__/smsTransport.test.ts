/**
 * @jest-environment node
 */
// File: __tests__/smsTransport.test.ts
import { generateIdentity, toPublicKeyBundle } from '../lib/crypto';
import { ChatDatabase } from '../lib/db';
import { isChatiteSms } from '../lib/smsCodec';
import { TransportRouter } from '../lib/transports/router';
import { SmsTransport, type SmsNativeBridge } from '../lib/transports/smsTransport';
import type { NativeSpooledSms } from '../modules/chatite-native';
import { createSqlJsExecutor } from './helpers/sqlJsExecutor';

function createMockSmsBridge(options?: {
  onSend?: (phone: string, payload: string) => void;
  spooled?: NativeSpooledSms[];
}): SmsNativeBridge {
  const queue = [...(options?.spooled ?? [])];
  return {
    isTelephonySupported: () => true,
    hasSmsPermissions: () => true,
    async sendSmsPacket(phoneNumber, payloadText) {
      options?.onSend?.(phoneNumber, payloadText);
      return true;
    },
    async drainPendingSmsInbox() {
      const drained = [...queue];
      queue.length = 0;
      return drained;
    },
  };
}

describe('SmsTransport + TransportRouter end-to-end', () => {
  const aliceId = generateIdentity('alice');
  const bobId = generateIdentity('bob');

  let aliceDb: ChatDatabase;
  let bobDb: ChatDatabase;
  let closeAlice: (() => void) | undefined;
  let closeBob: (() => void) | undefined;

  beforeEach(async () => {
    const a = await createSqlJsExecutor();
    const b = await createSqlJsExecutor();
    closeAlice = a.close;
    closeBob = b.close;
    aliceDb = new ChatDatabase(a.executor);
    bobDb = new ChatDatabase(b.executor);
    await aliceDb.init();
    await bobDb.init();
    await aliceDb.saveIdentity(toPublicKeyBundle(aliceId));
    await bobDb.saveIdentity(toPublicKeyBundle(bobId));
    await aliceDb.upsertContact({
      ...toPublicKeyBundle(bobId),
      phoneNumber: '+919876543210',
    });
    await bobDb.upsertContact({
      ...toPublicKeyBundle(aliceId),
      phoneNumber: '+919111122222',
    });
  });

  afterEach(() => {
    closeAlice?.();
    closeBob?.();
  });

  test('does not use SMS automatically when smsAutoFallback is false, but sends on forceTransport', async () => {
    const sent: Array<{ phone: string; payload: string }> = [];
    const aliceSms = new SmsTransport(aliceDb, {
      nativeBridge: createMockSmsBridge({
        onSend: (phone, payload) => sent.push({ phone, payload }),
      }),
    });
    const router = new TransportRouter(aliceDb, aliceId, { smsAutoFallback: false });
    router.registerTransport(aliceSms, true);
    await router.startAll();

    const queued = await router.sendTextMessage('bob', 'stay queued');
    expect(queued.status).toBe('queued');
    expect(sent).toHaveLength(0);

    const forced = await router.sendTextMessage('bob', 'emergency text', {
      forceTransport: 'sms',
    });
    expect(forced.status).toBe('sent');
    expect(forced.transportUsed).toBe('sms');
    expect(sent).toHaveLength(1);
    expect(sent[0].phone).toBe('+919876543210');
    expect(isChatiteSms(sent[0].payload)).toBe(true);
  });

  test('auto-falls back to SMS when smsAutoFallback is true and exchanges signed SMS ACK', async () => {
    let bobSms!: SmsTransport;
    let aliceSms!: SmsTransport;

    aliceSms = new SmsTransport(aliceDb, {
      nativeBridge: createMockSmsBridge({
        onSend: (_phone, payload) => {
          bobSms.handleRawIncomingSms('+919111122222', payload);
        },
      }),
    });
    bobSms = new SmsTransport(bobDb, {
      nativeBridge: createMockSmsBridge({
        onSend: (_phone, payload) => {
          aliceSms.handleRawIncomingSms('+919876543210', payload);
        },
      }),
    });

    const aliceRouter = new TransportRouter(aliceDb, aliceId, { smsAutoFallback: true });
    const bobRouter = new TransportRouter(bobDb, bobId, { smsAutoFallback: false });
    aliceRouter.registerTransport(aliceSms, true);
    bobRouter.registerTransport(bobSms, true);
    await Promise.all([aliceRouter.startAll(), bobRouter.startAll()]);

    const msg = await aliceRouter.sendTextMessage('bob', 'hello via encrypted sms');
    expect(msg.transportUsed).toBe('sms');

    await new Promise((r) => setTimeout(r, 50));

    const bobMsgs = await bobDb.getMessagesForContact('alice');
    expect(bobMsgs).toHaveLength(1);
    expect(bobMsgs[0].body).toBe('hello via encrypted sms');
    expect(bobMsgs[0].transportUsed).toBe('sms');

    // Bob's router should have sent a signed SMS ACK back even with auto-fallback off
    const aliceMsgs = await aliceDb.getMessagesForContact('bob');
    expect(aliceMsgs[0].status).toBe('delivered');
  });

  test('drains background-spooled encrypted SMS received while app was closed', async () => {
    let capturedPayload = '';
    const aliceSms = new SmsTransport(aliceDb, {
      nativeBridge: createMockSmsBridge({
        onSend: (_phone, payload) => {
          capturedPayload = payload;
        },
      }),
    });
    const aliceRouter = new TransportRouter(aliceDb, aliceId, { smsAutoFallback: true });
    aliceRouter.registerTransport(aliceSms, true);
    await aliceRouter.startAll();

    await aliceRouter.sendTextMessage('bob', 'arrived while killed');
    expect(isChatiteSms(capturedPayload)).toBe(true);

    // Bob starts later with spooled SMS waiting in native inbox
    const bobSms = new SmsTransport(bobDb, {
      nativeBridge: createMockSmsBridge({
        spooled: [
          {
            phoneNumber: '+919111122222',
            payload: capturedPayload,
            receivedAt: Date.now(),
          },
        ],
      }),
    });
    const bobRouter = new TransportRouter(bobDb, bobId);
    bobRouter.registerTransport(bobSms, true);
    await bobRouter.startAll();

    await new Promise((r) => setTimeout(r, 50));

    const bobMsgs = await bobDb.getMessagesForContact('alice');
    expect(bobMsgs).toHaveLength(1);
    expect(bobMsgs[0].body).toBe('arrived while killed');
    expect(bobMsgs[0].transportUsed).toBe('sms');
  });

  test('never sends media messages over SMS even when smsAutoFallback is true', async () => {
    const sent: string[] = [];
    const aliceSms = new SmsTransport(aliceDb, {
      nativeBridge: createMockSmsBridge({
        onSend: (_phone, payload) => sent.push(payload),
      }),
    });
    const router = new TransportRouter(aliceDb, aliceId, { smsAutoFallback: true });
    router.registerTransport(aliceSms, true);
    await router.startAll();

    const rec = await router.sendMediaMessage(
      'bob',
      'pic.jpg',
      'image/jpeg',
      new Uint8Array([1, 2, 3, 4])
    );
    expect(rec.status).toBe('queued');
    expect(sent).toHaveLength(0);
  });

  test('auto-sends emergency SOS GPS pin over encrypted SMS even when smsAutoFallback is false', async () => {
    let bobSms!: SmsTransport;
    let receivedSos: { from: string; sos?: boolean; lat: number; lon: number } | null = null;

    const aliceSms = new SmsTransport(aliceDb, {
      nativeBridge: createMockSmsBridge({
        onSend: (_phone, payload) => {
          bobSms.handleRawIncomingSms('+919111122222', payload);
        },
      }),
    });
    bobSms = new SmsTransport(bobDb, {
      nativeBridge: createMockSmsBridge(),
    });

    const aliceRouter = new TransportRouter(aliceDb, aliceId, { smsAutoFallback: false });
    const bobRouter = new TransportRouter(bobDb, bobId, {
      events: {
        onLocationReceived: (from, loc) => {
          receivedSos = { from, sos: loc.sos, lat: loc.lat, lon: loc.lon };
        },
      },
    });
    aliceRouter.registerTransport(aliceSms, true);
    bobRouter.registerTransport(bobSms, true);
    await Promise.all([aliceRouter.startAll(), bobRouter.startAll()]);

    const msg = await aliceRouter.sendLocationMessage('bob', {
      lat: 28.6139,
      lon: 77.2090,
      accuracyMeters: 6,
      sos: true,
      capturedAt: Date.now(),
    });
    expect(msg.transportUsed).toBe('sms');
    expect(msg.kind).toBe('location');

    await new Promise((r) => setTimeout(r, 50));

    expect(receivedSos).toEqual({
      from: 'alice',
      sos: true,
      lat: 28.6139,
      lon: 77.2090,
    });
    const bobMsgs = await bobDb.getMessagesForContact('alice');
    expect(bobMsgs).toHaveLength(1);
    expect(bobMsgs[0].kind).toBe('location');
  });
});
