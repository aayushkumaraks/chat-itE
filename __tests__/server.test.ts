// File: __tests__/server.test.ts
import { WebSocket as NodeWebSocket } from 'ws';
import { decryptEnvelope, encryptEnvelope, generateIdentity, toPublicKeyBundle } from '../lib/crypto';
import type { WireEnvelope } from '../lib/protocol';
import { InternetTransport } from '../lib/transports/internetTransport';
import { createSignalingServer, type SignalingServerHandle } from '../server/signalingServer';

describe('Signaling & E2EE store-and-forward relay server', () => {
  let handle: SignalingServerHandle;

  beforeEach(async () => {
    handle = await createSignalingServer(0, '127.0.0.1');
  });

  afterEach(async () => {
    await handle.close();
  });

  const makeFactory = () => (url: string) => new NodeWebSocket(url) as unknown as WebSocket;

  test('registers key bundles, looks up contacts, and relays E2EE envelopes live', async () => {
    const aliceId = generateIdentity('alice');
    const bobId = generateIdentity('bob');

    const aliceNet = new InternetTransport({
      serverUrl: handle.url,
      webSocketFactory: makeFactory(),
      enableWebRtc: false,
    });
    const bobNet = new InternetTransport({
      serverUrl: handle.url,
      webSocketFactory: makeFactory(),
      enableWebRtc: false,
    });

    const received: WireEnvelope[] = [];
    const bobReady = new Promise<void>((resolve) => {
      bobNet.setCallbacks({
        onPeerConnected: () => resolve(),
        onEnvelopeReceived: (_t, env) => received.push(env),
      });
    });
    const aliceReady = new Promise<void>((resolve) => {
      aliceNet.setCallbacks({ onPeerConnected: () => resolve() });
    });

    await Promise.all([
      aliceNet.start(toPublicKeyBundle(aliceId)),
      bobNet.start(toPublicKeyBundle(bobId)),
    ]);
    await Promise.all([aliceReady, bobReady]);
    // Allow server to process both clients' register frames
    await new Promise((r) => setTimeout(r, 50));

    const lookup = await aliceNet.lookupContact('bob');
    expect(lookup.found).toBe(true);
    expect(lookup.online).toBe(true);
    expect(lookup.keyBundle?.ed25519Pub).toBe(bobId.ed25519Pub);

    const env = encryptEnvelope({
      sender: aliceId,
      recipient: lookup.keyBundle!,
      payload: { text: 'hello via relay' },
    });

    const ok = await aliceNet.sendEnvelope('bob', env);
    expect(ok).toBe(true);

    await new Promise((r) => setTimeout(r, 50));
    expect(received).toHaveLength(1);
    const decrypted = decryptEnvelope(received[0], bobId, toPublicKeyBundle(aliceId));
    expect(decrypted.text).toBe('hello via relay');

    await aliceNet.stop();
    await bobNet.stop();
  });

  test('buffers opaque E2EE envelope when recipient is offline and flushes on reconnect', async () => {
    const aliceId = generateIdentity('alice');
    const bobId = generateIdentity('bob');

    const aliceNet = new InternetTransport({
      serverUrl: handle.url,
      webSocketFactory: makeFactory(),
      enableWebRtc: false,
    });
    const aliceReady = new Promise<void>((resolve) => {
      aliceNet.setCallbacks({ onPeerConnected: () => resolve() });
    });
    await aliceNet.start(toPublicKeyBundle(aliceId));
    await aliceReady;
    await new Promise((r) => setTimeout(r, 50));

    // Bob is offline right now
    const env = encryptEnvelope({
      sender: aliceId,
      recipient: toPublicKeyBundle(bobId),
      payload: { text: 'buffered offline message' },
    });
    await aliceNet.sendEnvelope('bob', env);
    await new Promise((r) => setTimeout(r, 50));
    expect(handle.getStats().queuedEnvelopes).toBe(1);

    // Bob connects later and should immediately receive buffered envelope
    const received: WireEnvelope[] = [];
    const bobNet = new InternetTransport({
      serverUrl: handle.url,
      webSocketFactory: makeFactory(),
      enableWebRtc: false,
    });
    bobNet.setCallbacks({
      onEnvelopeReceived: (_t, e) => received.push(e),
    });
    await bobNet.start(toPublicKeyBundle(bobId));
    await new Promise((r) => setTimeout(r, 80));

    expect(received).toHaveLength(1);
    expect(decryptEnvelope(received[0], bobId, toPublicKeyBundle(aliceId)).text).toBe(
      'buffered offline message'
    );
    expect(handle.getStats().queuedEnvelopes).toBe(0);

    await aliceNet.stop();
    await bobNet.stop();
  });
});
