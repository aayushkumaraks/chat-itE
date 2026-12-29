// File: __tests__/spatialRadar.test.ts
import {
  estimateDistanceFromRssi,
  haversineDistanceMeters,
  initialBearingDegrees,
  normalizeRelativeAzimuth,
  SpatialRadarTracker,
} from '../lib/spatialRadar';

describe('SpatialRadar math and source precedence', () => {
  test('computes haversine distance accurately for real-world coordinates', () => {
    // 1 degree of latitude ≈ 111.195 km
    const dist = haversineDistanceMeters(28.6139, 77.2090, 29.6139, 77.2090);
    expect(dist).toBeGreaterThan(110_000);
    expect(dist).toBeLessThan(112_500);
    expect(haversineDistanceMeters(28.6, 77.2, 28.6, 77.2)).toBeCloseTo(0, 5);
  });

  test('computes cardinal initial bearings and relative azimuth', () => {
    const north = initialBearingDegrees(0, 0, 1, 0);
    const east = initialBearingDegrees(0, 0, 0, 1);
    const south = initialBearingDegrees(1, 0, 0, 0);
    const west = initialBearingDegrees(0, 1, 0, 0);

    expect(north).toBeCloseTo(0, 1);
    expect(east).toBeCloseTo(90, 1);
    expect(south).toBeCloseTo(180, 1);
    expect(west).toBeCloseTo(270, 1);

    expect(normalizeRelativeAzimuth(10, 350)).toBeCloseTo(20, 5);
    expect(normalizeRelativeAzimuth(350, 10)).toBeCloseTo(-20, 5);
  });

  test('estimates BLE distance monotonically with RSSI', () => {
    const near = estimateDistanceFromRssi(-50);
    const mid = estimateDistanceFromRssi(-70);
    const far = estimateDistanceFromRssi(-90);
    expect(near).toBeLessThan(mid);
    expect(mid).toBeLessThan(far);
  });

  test('enforces UWB > BLE > GPS source precedence when fresh', () => {
    const tracker = new SpatialRadarTracker(60_000);
    const now = 1_000_000;

    tracker.updateFromGps(
      { lat: 28.6139, lon: 77.2090 },
      'alice',
      { lat: 28.6140, lon: 77.2090, capturedAt: now },
      0,
      now
    );
    expect(tracker.getActivePeers(now)[0].source).toBe('gps_bearing');

    tracker.updateBleProximity('alice', -60, now + 1000);
    expect(tracker.getActivePeers(now + 1000)[0].source).toBe('ble_rssi');

    tracker.updateUwbRanging('alice', 2.4, 5, 0, now + 2000);
    expect(tracker.getActivePeers(now + 2000)[0].source).toBe('uwb');

    // Fresh lower-precision GPS update must NOT overwrite fresh UWB fix
    tracker.updateFromGps(
      { lat: 28.6139, lon: 77.2090 },
      'alice',
      { lat: 28.6200, lon: 77.2100, capturedAt: now + 5000 },
      0,
      now + 5000
    );
    const current = tracker.getActivePeers(now + 5000)[0];
    expect(current.source).toBe('uwb');
    expect(current.distanceMeters).toBeCloseTo(2.4, 2);
  });

  test('identifies point-to-send target and prunes stale peers', () => {
    const tracker = new SpatialRadarTracker(10_000);
    const now = 500_000;

    tracker.updateUwbRanging('side_peer', 1.5, 75, 0, now);
    tracker.updateUwbRanging('far_ahead', 12.0, 2, 0, now);
    tracker.updateUwbRanging('target_peer', 2.2, -8, 0, now);

    const target = tracker.getPointToSendTarget(20, 5, now);
    expect(target?.username).toBe('target_peer');

    // After maxAgeMs, peers are pruned
    expect(tracker.getActivePeers(now + 15_000)).toEqual([]);
  });
});
