// File: lib/permissions.ts
import { PermissionsAndroid, Platform } from 'react-native';

export interface PermissionSummary {
  granted: boolean;
  details: Record<string, string>;
}

/**
 * Requests Android runtime permissions needed for Wi-Fi Direct, Bluetooth (BLE + Classic),
 * and Foreground Service notifications. Strictly AOSP permissions.
 */
export async function requestOfflineTransportPermissions(): Promise<PermissionSummary> {
  if (Platform.OS !== 'android') {
    return { granted: true, details: {} };
  }

  const sdk = typeof Platform.Version === 'number' ? Platform.Version : Number(Platform.Version);
  const perms: string[] = [];

  if (sdk >= 33) {
    perms.push(
      PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES,
      PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
    );
  } else {
    perms.push(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
  }

  if (sdk >= 31) {
    perms.push(
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE
    );
  } else if (!perms.includes(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION)) {
    perms.push(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
  }

  const results = await PermissionsAndroid.requestMultiple(perms as any);
  const allGranted = Object.values(results).every(
    (status) => status === PermissionsAndroid.RESULTS.GRANTED
  );

  return {
    granted: allGranted,
    details: results,
  };
}

/**
 * Requests Android background SMS permissions (F-Droid build only).
 * Used for encrypted emergency fallback over cellular SmsManager.
 */
export async function requestSmsPermissions(): Promise<PermissionSummary> {
  if (Platform.OS !== 'android') {
    return { granted: true, details: {} };
  }

  const perms = [
    PermissionsAndroid.PERMISSIONS.SEND_SMS,
    PermissionsAndroid.PERMISSIONS.RECEIVE_SMS,
    PermissionsAndroid.PERMISSIONS.READ_SMS,
  ];

  const results = await PermissionsAndroid.requestMultiple(perms as any);
  const allGranted = Object.values(results).every(
    (status) => status === PermissionsAndroid.RESULTS.GRANTED
  );

  return {
    granted: allGranted,
    details: results,
  };
}

/**
 * Requests Android runtime permissions for pure-AOSP LocationManager GPS pins
 * and UWB spatial ranging (API 31+).
 */
export async function requestLocationAndUwbPermissions(): Promise<PermissionSummary> {
  if (Platform.OS !== 'android') {
    return { granted: true, details: {} };
  }

  const sdk = typeof Platform.Version === 'number' ? Platform.Version : Number(Platform.Version);
  const perms: string[] = [
    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
    PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION,
  ];
  const uwbPerm = (PermissionsAndroid.PERMISSIONS as Record<string, string>).UWB_RANGING;
  if (sdk >= 31 && uwbPerm) {
    perms.push(uwbPerm);
  }

  const results = await PermissionsAndroid.requestMultiple(perms as any);
  const allGranted = Object.values(results).every(
    (status) => status === PermissionsAndroid.RESULTS.GRANTED
  );

  return {
    granted: allGranted,
    details: results,
  };
}
