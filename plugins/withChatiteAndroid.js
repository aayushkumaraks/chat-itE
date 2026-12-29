// File: plugins/withChatiteAndroid.js
const { withAndroidManifest } = require('expo/config-plugins');

/**
 * Expo Config Plugin for chat-itE (strictly AOSP / F-Droid, zero Play Services).
 * Configures Wi-Fi Direct, Bluetooth (BLE + Classic), Foreground Service,
 * optional full background SMS permissions for F-Droid builds, and optional hardware features.
 */
function ensurePermission(manifest, name, extraAttrs = {}) {
  manifest['uses-permission'] = manifest['uses-permission'] || [];
  const exists = manifest['uses-permission'].some(
    (entry) => entry.$ && entry.$['android:name'] === name
  );
  if (!exists) {
    manifest['uses-permission'].push({
      $: {
        'android:name': name,
        ...extraAttrs,
      },
    });
  }
}

function ensureFeature(manifest, name, required = false) {
  manifest['uses-feature'] = manifest['uses-feature'] || [];
  const exists = manifest['uses-feature'].some(
    (entry) => entry.$ && entry.$['android:name'] === name
  );
  if (!exists) {
    manifest['uses-feature'].push({
      $: {
        'android:name': name,
        'android:required': String(required),
      },
    });
  }
}

module.exports = function withChatiteAndroid(config, props = {}) {
  const enableSmsTransport = props.enableSmsTransport !== false;

  return withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults.manifest;

    // Ensure xmlns:android and xmlns:tools are present
    manifest.$ = manifest.$ || {};
    manifest.$['xmlns:android'] =
      manifest.$['xmlns:android'] || 'http://schemas.android.com/apk/res/android';
    manifest.$['xmlns:tools'] =
      manifest.$['xmlns:tools'] || 'http://schemas.android.com/tools';

    // Network & Wi-Fi / Wi-Fi Direct
    ensurePermission(manifest, 'android.permission.INTERNET');
    ensurePermission(manifest, 'android.permission.ACCESS_NETWORK_STATE');
    ensurePermission(manifest, 'android.permission.ACCESS_WIFI_STATE');
    ensurePermission(manifest, 'android.permission.CHANGE_WIFI_STATE');
    ensurePermission(manifest, 'android.permission.CHANGE_NETWORK_STATE');
    ensurePermission(manifest, 'android.permission.NEARBY_WIFI_DEVICES', {
      'android:usesPermissionFlags': 'neverForLocation',
    });
    ensurePermission(manifest, 'android.permission.ACCESS_FINE_LOCATION');
    ensurePermission(manifest, 'android.permission.ACCESS_COARSE_LOCATION');

    // Bluetooth (legacy maxSdkVersion 30 + Android 12+ granular permissions)
    ensurePermission(manifest, 'android.permission.BLUETOOTH', {
      'android:maxSdkVersion': '30',
    });
    ensurePermission(manifest, 'android.permission.BLUETOOTH_ADMIN', {
      'android:maxSdkVersion': '30',
    });
    ensurePermission(manifest, 'android.permission.BLUETOOTH_SCAN', {
      'android:usesPermissionFlags': 'neverForLocation',
    });
    ensurePermission(manifest, 'android.permission.BLUETOOTH_CONNECT');
    ensurePermission(manifest, 'android.permission.BLUETOOTH_ADVERTISE');

    // Foreground service & background reliability
    ensurePermission(manifest, 'android.permission.FOREGROUND_SERVICE');
    ensurePermission(manifest, 'android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE');
    ensurePermission(manifest, 'android.permission.FOREGROUND_SERVICE_DATA_SYNC');
    ensurePermission(manifest, 'android.permission.POST_NOTIFICATIONS');
    ensurePermission(manifest, 'android.permission.RECEIVE_BOOT_COMPLETED');
    ensurePermission(manifest, 'android.permission.WAKE_LOCK');

    // Phase 3: NFC tap-to-pair & UWB spatial ranging permissions
    ensurePermission(manifest, 'android.permission.NFC');
    ensurePermission(manifest, 'android.permission.UWB_RANGING');

    // F-Droid full background SMS fallback permissions (hook reserved for Phase 2 SmsManager transport)
    if (enableSmsTransport) {
      ensurePermission(manifest, 'android.permission.SEND_SMS');
      ensurePermission(manifest, 'android.permission.RECEIVE_SMS');
      ensurePermission(manifest, 'android.permission.READ_SMS');
    }

    // Declare hardware features as optional so devices missing one radio can still install
    ensureFeature(manifest, 'android.hardware.wifi.direct', false);
    ensureFeature(manifest, 'android.hardware.bluetooth', false);
    ensureFeature(manifest, 'android.hardware.bluetooth_le', false);
    ensureFeature(manifest, 'android.hardware.telephony', false);
    ensureFeature(manifest, 'android.hardware.nfc', false);
    ensureFeature(manifest, 'android.hardware.nfc.hce', false);
    ensureFeature(manifest, 'android.hardware.uwb', false);
    ensureFeature(manifest, 'android.hardware.location.gps', false);

    // Ensure application metadata documents F-Droid SMS build flag
    const application = manifest.application && manifest.application[0];
    if (application) {
      application['meta-data'] = application['meta-data'] || [];
      const metaName = 'com.chatite.ENABLE_SMS_TRANSPORT';
      const existingMeta = application['meta-data'].find(
        (m) => m.$ && m.$['android:name'] === metaName
      );
      if (!existingMeta) {
        application['meta-data'].push({
          $: {
            'android:name': metaName,
            'android:value': String(enableSmsTransport),
          },
        });
      }
    }

    return modConfig;
  });
};
