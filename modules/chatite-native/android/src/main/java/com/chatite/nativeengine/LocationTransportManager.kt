package com.chatite.nativeengine

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.CancellationSignal
import androidx.core.content.ContextCompat

/**
 * Pure AOSP GPS/Location provider using android.location.LocationManager.
 * Strictly avoids Google Play Services FusedLocationProviderClient.
 */
class LocationTransportManager(private val context: Context) {
  private val locationManager: LocationManager? =
    context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager

  fun isSupported(): Boolean {
    val pm = context.packageManager
    return locationManager != null && (
      pm.hasSystemFeature(PackageManager.FEATURE_LOCATION_GPS) ||
        pm.hasSystemFeature(PackageManager.FEATURE_LOCATION_NETWORK)
      )
  }

  fun hasLocationPermission(): Boolean {
    return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
      PackageManager.PERMISSION_GRANTED ||
      ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) ==
      PackageManager.PERMISSION_GRANTED
  }

  @SuppressLint("MissingPermission")
  fun getCurrentLocation(onResult: (Map<String, Any>?, String?) -> Unit) {
    val lm = locationManager
    if (lm == null || !isSupported()) {
      onResult(null, "GPS/Location hardware not available")
      return
    }
    if (!hasLocationPermission()) {
      onResult(null, "Missing ACCESS_FINE_LOCATION / ACCESS_COARSE_LOCATION permission")
      return
    }

    val bestLast = getBestLastKnownLocation(lm)

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val preferredProvider = when {
        lm.isProviderEnabled(LocationManager.GPS_PROVIDER) -> LocationManager.GPS_PROVIDER
        lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER) -> LocationManager.NETWORK_PROVIDER
        else -> null
      }

      if (preferredProvider != null) {
        val signal = CancellationSignal()
        try {
          lm.getCurrentLocation(
            preferredProvider,
            signal,
            ContextCompat.getMainExecutor(context)
          ) { location ->
            val chosen = location ?: bestLast
            if (chosen != null) {
              onResult(toMap(chosen), null)
            } else {
              onResult(null, "No GPS fix available yet")
            }
          }
          return
        } catch (_: Exception) {
          // Fall through to cached location
        }
      }
    }

    if (bestLast != null) {
      onResult(toMap(bestLast), null)
    } else {
      onResult(null, "No cached GPS location available. Enable Location and step outdoors.")
    }
  }

  @SuppressLint("MissingPermission")
  private fun getBestLastKnownLocation(lm: LocationManager): Location? {
    val providers = listOf(
      LocationManager.GPS_PROVIDER,
      LocationManager.NETWORK_PROVIDER,
      LocationManager.PASSIVE_PROVIDER
    )
    var best: Location? = null
    for (p in providers) {
      val loc = try {
        lm.getLastKnownLocation(p)
      } catch (_: Exception) {
        null
      } ?: continue
      if (best == null || loc.time > best.time) {
        best = loc
      }
    }
    return best
  }

  private fun toMap(loc: Location): Map<String, Any> {
    return mapOf(
      "lat" to loc.latitude,
      "lon" to loc.longitude,
      "accuracyMeters" to loc.accuracy.toDouble(),
      "altitudeMeters" to loc.altitude,
      "timestamp" to loc.time.toDouble(),
      "provider" to (loc.provider ?: "unknown")
    )
  }
}
