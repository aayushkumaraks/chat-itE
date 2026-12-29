// File: lib/protocol.ts

export type TransportKind = 'wifi_direct' | 'internet' | 'bluetooth' | 'sms';

export type EnvelopeType =
  | 'msg'
  | 'ack'
  | 'key_bundle'
  | 'media_chunk'
  | 'ping'
  | 'pong';

export type MessageKind = 'text' | 'media' | 'location';

export type MessageStatus = 'queued' | 'sent' | 'delivered' | 'failed';

export interface IdentityKeyBundle {
  username: string;
  ed25519Pub: string; // base64
  x25519Pub: string;  // base64
}

export interface WireMediaChunk {
  mediaId: string;
  index: number;
  total: number;
  nonce: string;      // base64
  ciphertext: string; // base64
}

export interface WireEnvelope {
  v: 1;
  type: EnvelopeType;
  id: string;
  from: string;
  to: string;
  ts: number;
  ttl: number;
  hop: number;
  maxHops?: number;
  kind?: MessageKind;
  ephemeralPub?: string; // base64
  nonce?: string;        // base64
  ciphertext?: string;   // base64
  sig?: string;          // base64 Ed25519 signature
  keyBundle?: IdentityKeyBundle;
  ackFor?: string;
  mediaChunk?: WireMediaChunk;
}

export interface MediaDescriptor {
  mediaId: string;
  fileName: string;
  mimeType: string;
  size: number;
  totalChunks: number;
  mediaKeyB64: string;
  sha256: string; // hex
}

export interface LocationPayload {
  lat: number;
  lon: number;
  accuracyMeters?: number;
  altitudeMeters?: number;
  label?: string;
  sos?: boolean;
  capturedAt: number;
}

export interface DecryptedMessagePayload {
  text?: string;
  media?: MediaDescriptor;
  location?: LocationPayload;
}

export const PROTOCOL_VERSION = 1 as const;
export const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const DEFAULT_MESH_MAX_HOPS = 5;
export const MAX_MESH_HOPS = 8;
export const MAX_FRAME_BYTES = 10 * 1024 * 1024; // 10 MiB

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Encodes a WireEnvelope as a 4-byte big-endian length-prefixed UTF-8 JSON frame.
 * Mirrors the Kotlin PacketFramer.kt format exactly.
 */
export function encodeFrame(envelope: WireEnvelope): Uint8Array {
  const json = JSON.stringify(envelope);
  const body = textEncoder.encode(json);
  if (body.byteLength === 0 || body.byteLength > MAX_FRAME_BYTES) {
    throw new Error(`Frame size out of bounds: ${body.byteLength} bytes`);
  }
  const frame = new Uint8Array(4 + body.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(0, body.byteLength, false); // big-endian
  frame.set(body, 4);
  return frame;
}

/**
 * Streaming decoder for 4-byte big-endian length-prefixed UTF-8 JSON frames.
 */
export class FrameDecoder {
  private buffer: Uint8Array = new Uint8Array(0);
  private readonly maxFrameBytes: number;

  constructor(maxFrameBytes: number = MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Uint8Array): WireEnvelope[] {
    if (chunk.byteLength === 0) return [];

    const combined = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    combined.set(this.buffer, 0);
    combined.set(chunk, this.buffer.byteLength);
    this.buffer = combined;

    const frames: WireEnvelope[] = [];
    let offset = 0;

    while (this.buffer.byteLength - offset >= 4) {
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        4
      );
      const length = view.getUint32(0, false);

      if (length === 0 || length > this.maxFrameBytes) {
        this.buffer = new Uint8Array(0);
        throw new Error(`Invalid frame length: ${length}`);
      }

      if (this.buffer.byteLength - offset - 4 < length) {
        break; // wait for more bytes
      }

      const body = this.buffer.subarray(offset + 4, offset + 4 + length);
      const json = textDecoder.decode(body);
      const parsed = JSON.parse(json) as WireEnvelope;
      frames.push(parsed);
      offset += 4 + length;
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }

    return frames;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
  }
}

export function isWireEnvelope(value: unknown): value is WireEnvelope {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 1 &&
    typeof v.type === 'string' &&
    typeof v.id === 'string' &&
    typeof v.from === 'string' &&
    typeof v.to === 'string' &&
    typeof v.ts === 'number' &&
    typeof v.ttl === 'number' &&
    typeof v.hop === 'number'
  );
}
