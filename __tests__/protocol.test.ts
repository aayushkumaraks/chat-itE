// File: __tests__/protocol.test.ts
import {
  DEFAULT_TTL_SECONDS,
  encodeFrame,
  FrameDecoder,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  type WireEnvelope,
} from '../lib/protocol';

function makeEnvelope(id: string, text: string): WireEnvelope {
  return {
    v: PROTOCOL_VERSION,
    type: 'msg',
    id,
    from: 'alice',
    to: 'bob',
    ts: 1700000000000,
    ttl: DEFAULT_TTL_SECONDS,
    hop: 0,
    ciphertext: text,
  };
}

describe('Wire protocol framing', () => {
  test('encodes and decodes a single frame', () => {
    const env = makeEnvelope('1', 'hello world');
    const frame = encodeFrame(env);
    const decoder = new FrameDecoder();
    const out = decoder.push(frame);
    expect(out).toEqual([env]);
  });

  test('reassembles a frame split across arbitrary byte chunks', () => {
    const env = makeEnvelope('2', 'split across bluetooth rfcomm reads 🚀');
    const frame = encodeFrame(env);
    const decoder = new FrameDecoder();

    const received: WireEnvelope[] = [];
    for (let i = 0; i < frame.length; i += 3) {
      received.push(...decoder.push(frame.subarray(i, Math.min(frame.length, i + 3))));
    }
    expect(received).toEqual([env]);
  });

  test('decodes multiple concatenated frames from one buffer', () => {
    const e1 = makeEnvelope('a', 'first');
    const e2 = makeEnvelope('b', 'second');
    const f1 = encodeFrame(e1);
    const f2 = encodeFrame(e2);

    const combined = new Uint8Array(f1.length + f2.length);
    combined.set(f1, 0);
    combined.set(f2, f1.length);

    const decoder = new FrameDecoder();
    expect(decoder.push(combined)).toEqual([e1, e2]);
  });

  test('throws on invalid oversized frame length header', () => {
    const bad = new Uint8Array(4);
    new DataView(bad.buffer).setUint32(0, MAX_FRAME_BYTES + 1, false);
    const decoder = new FrameDecoder();
    expect(() => decoder.push(bad)).toThrow(/Invalid frame length/);
  });
});
