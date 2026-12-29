package com.chatite.nativeengine

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import java.util.concurrent.ConcurrentHashMap

/**
 * Pure AOSP UWB capability detection and session bridge.
 * Deliberately avoids `androidx.core:core-uwb` because that artifact transitively pulls
 * Google Play Services (`com.google.android.gms:play-services-nearby`).
 * On AOSP/F-Droid builds this exposes hardware support, permission state, and active
 * session hooks so the Spatial Radar degrades gracefully to BLE RSSI and GPS bearing.
 */
class UwbRangingManager(
  private val context: Context,
  private val onError: (String) -> Unit
) {
  companion object {
    const val FEATURE_UWB = "android.hardware.uwb"
  }

  private val activePeers = ConcurrentHashMap.newKeySet<String>()

  fun isSupported(): Boolean {
    return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
      context.packageManager.hasSystemFeature(FEATURE_UWB)
  }

  fun hasUwbPermission(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      ContextCompat.checkSelfPermission(context, Manifest.permission.UWB_RANGING) ==
        PackageManager.PERMISSION_GRANTED
    } else {
      false
    }
  }

  fun getStatus(): Map<String, Any> {
    return mapOf(
      "supported" to isSupported(),
      "permissionGranted" to hasUwbPermission(),
      "activePeers" to activePeers.toList()
    )
  }

  fun startRanging(peerUsername: String): Boolean {
    if (!isSupported()) {
      onError("UWB hardware not available; Spatial Radar uses BLE proximity & GPS bearing")
      return false
    }
    if (!hasUwbPermission()) {
      onError("Missing UWB_RANGING permission")
      return false
    }
    // System-level UwbManager APIs are privileged (@SystemApi) on AOSP without GMS.
    // Track peer intent cleanly so future privileged/FiRa UCI plugins can attach here.
    activePeers.add(peerUsername.lowercase())
    return true
  }

  fun stopRanging(peerUsername: String) {
    activePeers.remove(peerUsername.lowercase())
  }
}
