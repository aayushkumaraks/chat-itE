package com.chatite.nativeengine

import android.content.pm.PackageManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Expo Module exposing pure-AOSP offline transports (Wi-Fi Direct, Bluetooth BLE+RFCOMM,
 * SMS, NFC HCE+ReaderMode, GPS LocationManager, UWB capability detection)
 * and the Foreground Service to React Native. Zero Google Play Services.
 */
class ChatiteNativeModule : Module(), TransportCallbacks {
  private var nfcManager: NfcPairingManager? = null
  private var locationManager: LocationTransportManager? = null
  private var uwbManager: UwbRangingManager? = null

  private fun getNfcManager(): NfcPairingManager? {
    val ctx = appContext.reactContext ?: return null
    if (nfcManager == null) {
      nfcManager = NfcPairingManager(
        context = ctx,
        onCardReceived = { cardJson ->
          sendEvent("onNfcCardReceived", mapOf("cardJson" to cardJson))
        },
        onError = { message ->
          sendEvent("onTransportError", mapOf("transport" to "nfc", "message" to message))
        }
      )
    }
    return nfcManager
  }

  private fun getLocationManager(): LocationTransportManager? {
    val ctx = appContext.reactContext ?: return null
    if (locationManager == null) {
      locationManager = LocationTransportManager(ctx)
    }
    return locationManager
  }

  private fun getUwbManager(): UwbRangingManager? {
    val ctx = appContext.reactContext ?: return null
    if (uwbManager == null) {
      uwbManager = UwbRangingManager(ctx) { message ->
        sendEvent("onTransportError", mapOf("transport" to "uwb", "message" to message))
      }
    }
    return uwbManager
  }

  override fun definition() = ModuleDefinition {
    Name("ChatiteNative")

    Events(
      "onPeerDiscovered",
      "onPeerConnected",
      "onPeerDisconnected",
      "onPacketReceived",
      "onTransportStateChanged",
      "onTransportError",
      "onNfcCardReceived",
      "onUwbRangingUpdate"
    )

    Function("getCapabilities") {
      val ctx = appContext.reactContext
      val pm = ctx?.packageManager
      val nfc = getNfcManager()
      val loc = getLocationManager()
      val uwb = getUwbManager()
      mapOf(
        "wifiDirect" to (pm?.hasSystemFeature(PackageManager.FEATURE_WIFI_DIRECT) == true),
        "bluetooth" to (pm?.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH) == true),
        "ble" to (pm?.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE) == true),
        "telephony" to (pm?.hasSystemFeature(PackageManager.FEATURE_TELEPHONY) == true),
        "smsPermissions" to (ctx?.let { SmsTransportManager.hasSmsPermissions(it) } == true),
        "nfcSupported" to (nfc?.isSupported() == true),
        "nfcEnabled" to (nfc?.isEnabled() == true),
        "uwbSupported" to (uwb?.isSupported() == true),
        "uwbPermission" to (uwb?.hasUwbPermission() == true),
        "gpsSupported" to (loc?.isSupported() == true),
        "locationPermission" to (loc?.hasLocationPermission() == true),
        "serviceRunning" to ChatiteTransportService.isRunning
      )
    }

    AsyncFunction("startService") {
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      ChatiteTransportService.ensureManagers(ctx, this@ChatiteNativeModule)
      ChatiteTransportService.start(ctx)
      true
    }

    AsyncFunction("stopService") {
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      ChatiteTransportService.stop(ctx)
      true
    }

    AsyncFunction("startWifiDirectDiscovery") { username: String, pubKeyShort: String, keyBundleJson: String? ->
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      ChatiteTransportService.ensureManagers(ctx, this@ChatiteNativeModule)
      ChatiteTransportService.wifiDirectManager?.startDiscovery(username, pubKeyShort, keyBundleJson)
      true
    }

    AsyncFunction("stopWifiDirectDiscovery") {
      ChatiteTransportService.wifiDirectManager?.stopDiscovery()
      true
    }

    AsyncFunction("connectWifiDirectPeer") { deviceAddress: String ->
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      ChatiteTransportService.ensureManagers(ctx, this@ChatiteNativeModule)
      ChatiteTransportService.wifiDirectManager?.connectPeer(deviceAddress)
      true
    }

    AsyncFunction("sendWifiDirectPacket") { peerId: String, envelopeJson: String ->
      ChatiteTransportService.wifiDirectManager?.sendPacket(peerId, envelopeJson) ?: false
    }

    AsyncFunction("startBluetoothDiscovery") { username: String, keyBundleJson: String? ->
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      ChatiteTransportService.ensureManagers(ctx, this@ChatiteNativeModule)
      ChatiteTransportService.bluetoothManager?.startDiscovery(username, keyBundleJson)
      true
    }

    AsyncFunction("stopBluetoothDiscovery") {
      ChatiteTransportService.bluetoothManager?.stopDiscovery()
      true
    }

    AsyncFunction("connectBluetoothPeer") { macAddress: String ->
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      ChatiteTransportService.ensureManagers(ctx, this@ChatiteNativeModule)
      ChatiteTransportService.bluetoothManager?.connectPeer(macAddress)
      true
    }

    AsyncFunction("sendBluetoothPacket") { peerId: String, envelopeJson: String ->
      ChatiteTransportService.bluetoothManager?.sendPacket(peerId, envelopeJson) ?: false
    }

    AsyncFunction("sendSmsPacket") { phoneNumber: String, payloadText: String ->
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      ChatiteTransportService.ensureManagers(ctx, this@ChatiteNativeModule)
      ChatiteTransportService.smsManager?.sendSms(phoneNumber, payloadText) ?: false
    }

    AsyncFunction("drainPendingSmsInbox") {
      val ctx = appContext.reactContext ?: return@AsyncFunction emptyList<Map<String, Any>>()
      ChatiteTransportService.ensureManagers(ctx, this@ChatiteNativeModule)
      SmsTransportManager.drainSpooledSms(ctx)
    }

    AsyncFunction("startNfcPairing") { localCardJson: String ->
      val mgr = getNfcManager() ?: return@AsyncFunction false
      mgr.startPairing(appContext.currentActivity, localCardJson)
    }

    AsyncFunction("stopNfcPairing") {
      nfcManager?.stopPairing(appContext.currentActivity)
      true
    }

    AsyncFunction("getCurrentLocation") { promise: Promise ->
      val mgr = getLocationManager()
      if (mgr == null) {
        promise.resolve(null)
        return@AsyncFunction
      }
      mgr.getCurrentLocation { result, error ->
        if (result != null) {
          promise.resolve(result)
        } else {
          if (error != null) {
            sendEvent("onTransportError", mapOf("transport" to "gps", "message" to error))
          }
          promise.resolve(null)
        }
      }
    }

    AsyncFunction("startUwbRanging") { peerUsername: String ->
      getUwbManager()?.startRanging(peerUsername) ?: false
    }

    AsyncFunction("stopUwbRanging") { peerUsername: String ->
      getUwbManager()?.stopRanging(peerUsername)
      true
    }

    Function("getConnectedPeers") {
      mapOf(
        "wifi_direct" to (ChatiteTransportService.wifiDirectManager?.getConnectedPeerIds() ?: emptyList<String>()),
        "bluetooth" to (ChatiteTransportService.bluetoothManager?.getConnectedPeerIds() ?: emptyList<String>())
      )
    }

    OnDestroy {
      nfcManager?.stopPairing(appContext.currentActivity)
      if (ChatiteTransportService.activeCallbacks === this@ChatiteNativeModule) {
        ChatiteTransportService.activeCallbacks = null
      }
    }
  }

  override fun onPeerDiscovered(transport: String, peerId: String, username: String, address: String) {
    sendEvent(
      "onPeerDiscovered",
      mapOf(
        "transport" to transport,
        "peerId" to peerId,
        "username" to username,
        "address" to address
      )
    )
  }

  override fun onPeerConnected(transport: String, peerId: String, address: String) {
    sendEvent(
      "onPeerConnected",
      mapOf(
        "transport" to transport,
        "peerId" to peerId,
        "address" to address
      )
    )
  }

  override fun onPeerDisconnected(transport: String, peerId: String) {
    sendEvent(
      "onPeerDisconnected",
      mapOf(
        "transport" to transport,
        "peerId" to peerId
      )
    )
  }

  override fun onPacketReceived(transport: String, fromPeer: String, envelopeJson: String) {
    sendEvent(
      "onPacketReceived",
      mapOf(
        "transport" to transport,
        "fromPeer" to fromPeer,
        "envelopeJson" to envelopeJson
      )
    )
  }

  override fun onTransportStateChanged(transport: String, state: String) {
    sendEvent(
      "onTransportStateChanged",
      mapOf(
        "transport" to transport,
        "state" to state
      )
    )
  }

  override fun onTransportError(transport: String, message: String) {
    sendEvent(
      "onTransportError",
      mapOf(
        "transport" to transport,
        "message" to message
      )
    )
  }
}
