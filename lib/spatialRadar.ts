// File: lib/spatialRadar.ts
import type { LocationPayload } from './protocol';

export type SpatialSource = 'uwb' | 'ble_rssi' | 'gps_bearing';

export interface SpatialPeerSample {
  peerId: string;
  username: string;
  distanceMeters: number;
  azimuthDeg: number | null; // -180..+180 relative to forward direction (0 = straight ahead)
  elevationDeg?: number | null;
  source: SpatialSource;
  updatedAt: number;
}

const EARTH_RADIUS_M = 6371000;
const SOURCE_RANK: Record<SpatialSource, number> = {
  uwb: 3,
  ble_rssi: 2,
  gps_bearing: 1,
};
const FRESH_OVERRIDE_MS = 30_000;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

function toDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

/**
 * Computes great-circle distance between two WGS-84 coordinates in meters.
 */
export function haversineDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const rLat1 = toRad(lat1);
  const rLat2 = toRad(lat2);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

/**
 * Computes initial compass bearing from point 1 to point 2 in degrees [0, 360).
 * 0 = North, 90 = East, 180 = South, 270 = West.
 */
export function initialBearingDegrees(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const rLat1 = toRad(lat1);
  const rLat2 = toRad(lat2);
  const dLon = toRad(lon2 - lon1);

  const y = Math.sin(dLon) * Math.cos(rLat2);
  const x =
    Math.cos(rLat1) * Math.sin(rLat2) -
    Math.sin(rLat1) * Math.cos(rLat2) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/**
 * Normalizes difference between target bearing and device heading into [-180, +180].
 * Positive = target is to the right; Negative = target is to the left.
 */
export function normalizeRelativeAzimuth(bearingDeg: number, headingDeg: number): number {
  let diff = ((bearingDeg - headingDeg) % 360 + 540) % 360 - 180;
  if (diff === -180) diff = 180;
  return diff;
}

/**
 * Rough distance estimate from BLE RSSI using log-distance path loss model.
 */
export function estimateDistanceFromRssi(
  rssi: number,
  txPowerAt1m = -59,
  pathLossExponent = 2.4
): number {
  if (rssi >= 0) return 0.5;
  const ratio = (txPowerAt1m - rssi) / (10 * pathLossExponent);
  return Math.max(0.2, Math.min(200, Math.pow(10, ratio)));
}

/**
 * Tracks nearby peer positions from UWB ranging, BLE RSSI, and E2EE GPS pins.
 * Source precedence when fresh (< 30s): UWB > BLE RSSI > GPS bearing.
 */
export class SpatialRadarTracker {
  private readonly peers = new Map<string, SpatialPeerSample>();
  private readonly maxAgeMs: number;

  constructor(maxAgeMs = 120_000) {
    this.maxAgeMs = maxAgeMs;
  }

  private applySample(sample: SpatialPeerSample): void {
    const key = sample.username.trim().toLowerCase();
    const existing = this.peers.get(key);
    if (existing) {
      const existingFresh = sample.updatedAt - existing.updatedAt < FRESH_OVERRIDE_MS;
      if (existingFresh && SOURCE_RANK[existing.source] > SOURCE_RANK[sample.source]) {
        return; // Keep higher-precision fresh source
      }
    }
    this.peers.set(key, {
      ...sample,
      username: key,
    });
  }

  updateUwbRanging(
    username: string,
    distanceMeters: number,
    azimuthDeg: number | null,
    elevationDeg: number | null = null,
    updatedAt = Date.now()
  ): void {
    this.applySample({
      peerId: username.trim().toLowerCase(),
      username: username.trim().toLowerCase(),
      distanceMeters: Math.max(0, distanceMeters),
      azimuthDeg,
      elevationDeg,
      source: 'uwb',
      updatedAt,
    });
  }

  updateBleProximity(
    username: string,
    rssi: number,
    updatedAt = Date.now()
  ): void {
    this.applySample({
      peerId: username.trim().toLowerCase(),
      username: username.trim().toLowerCase(),
      distanceMeters: estimateDistanceFromRssi(rssi),
      azimuthDeg: null,
      source: 'ble_rssi',
      updatedAt,
    });
  }

  updateFromGps(
    localLoc: Pick<LocationPayload, 'lat' | 'lon'>,
    peerUsername: string,
    peerLoc: Pick<LocationPayload, 'lat' | 'lon' | 'capturedAt'>,
    localHeadingDeg = 0,
    updatedAt = Date.now()
  ): SpatialPeerSample {
    const distanceMeters = haversineDistanceMeters(
      localLoc.lat,
      localLoc.lon,
      peerLoc.lat,
      peerLoc.lon
    );
    const bearing = initialBearingDegrees(
      localLoc.lat,
      localLoc.lon,
      peerLoc.lat,
      peerLoc.lon
    );
    const sample: SpatialPeerSample = {
      peerId: peerUsername.trim().toLowerCase(),
      username: peerUsername.trim().toLowerCase(),
      distanceMeters,
      azimuthDeg: normalizeRelativeAzimuth(bearing, localHeadingDeg),
      source: 'gps_bearing',
      updatedAt,
    };
    this.applySample(sample);
    return this.peers.get(sample.username)!;
  }

  getActivePeers(now = Date.now()): SpatialPeerSample[] {
    const active: SpatialPeerSample[] = [];
    for (const [key, sample] of this.peers) {
      if (now - sample.updatedAt > this.maxAgeMs) {
        this.peers.delete(key);
        continue;
      }
      active.push(sample);
    }
    return active.sort((a, b) => a.distanceMeters - b.distanceMeters);
  }

  /**
   * Returns the closest peer directly aligned in front of the device for "point-to-send".
   */
  getPointToSendTarget(
    maxAngleDeg = 20,
    maxDistanceMeters = 5,
    now = Date.now()
  ): SpatialPeerSample | null {
    const active = this.getActivePeers(now);
    for (const peer of active) {
      if (
        peer.azimuthDeg !== null &&
        Math.abs(peer.azimuthDeg) <= maxAngleDeg &&
        peer.distanceMeters <= maxDistanceMeters
      ) {
        return peer;
      }
    }
    return null;
  }

  clear(): void {
    this.peers.clear();
  }
}
