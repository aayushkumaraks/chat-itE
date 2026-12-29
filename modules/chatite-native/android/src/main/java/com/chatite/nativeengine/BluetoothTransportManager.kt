package com.chatite.nativeengine

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothServerSocket
import android.bluetooth.BluetoothSocket
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.ParcelUuid
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.DataInputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Pure AOSP Bluetooth transport manager (zero Google Play Services).
 * - Uses BLE Advertising & Scanning with chat-itE service UUID for low-power peer discovery.
 * - Uses Bluetooth Classic RFCOMM sockets with PacketFramer for reliable offline message & media delivery.
 */
class BluetoothTransportManager(
  private val context: Context,
  private val callbacks: TransportCallbacks
) {
  companion object {
    const val TRANSPORT_NAME = "bluetooth"
    val SERVICE_UUID: UUID = UUID.fromString("0000c4a7-0000-1000-8000-00805f9b34fb")
    val SERVICE_PARCEL_UUID: ParcelUuid = ParcelUuid(SERVICE_UUID)
    const val SDP_NAME = "ChatItE"
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val bluetoothManager: BluetoothManager? =
    context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
  private val adapter: BluetoothAdapter?
    get() = bluetoothManager?.adapter

  private var leAdvertiser: BluetoothLeAdvertiser? = null
  private var leScanner: BluetoothLeScanner? = null
  private var serverSocket: BluetoothServerSocket? = null
  private var acceptJob: Job? = null

  private var localUsername: String = ""
  private var localKeyBundleJson: String? = null
  private var isDiscovering = false

  private val socketsByPeer = ConcurrentHashMap<String, BluetoothSocket>()
  private val macToUsername = ConcurrentHashMap<String, String>()

  private val advertiseCallback = object : AdvertiseCallback() {
    override fun onStartSuccess(settingsInEffect: AdvertiseSettings?) {
      callbacks.onTransportStateChanged(TRANSPORT_NAME, "advertising")
    }

    override fun onStartFailure(errorCode: Int) {
      callbacks.onTransportError(TRANSPORT_NAME, "BLE advertise failed: $errorCode")
    }
  }

  private val scanCallback = object : ScanCallback() {
    @SuppressLint("MissingPermission")
    override fun onScanResult(callbackType: Int, result: ScanResult?) {
      result ?: return
      val device = result.device ?: return
      val record = result.scanRecord
      val serviceData = record?.getServiceData(SERVICE_PARCEL_UUID)
      val advertisedUsername = serviceData
        ?.toString(Charsets.UTF_8)
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?: record?.deviceName
        ?: device.address

      callbacks.onPeerDiscovered(
        transport = TRANSPORT_NAME,
        peerId = device.address,
        username = advertisedUsername,
        address = device.address
      )
    }

    override fun onScanFailed(errorCode: Int) {
      callbacks.onTransportError(TRANSPORT_NAME, "BLE scan failed: $errorCode")
    }
  }

  fun isSupported(): Boolean {
    val pm = context.packageManager
    return pm.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH) && adapter != null
  }

  fun isBleSupported(): Boolean {
    return isSupported() && context.packageManager.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)
  }

  fun hasBluetoothPermissions(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN) ==
        PackageManager.PERMISSION_GRANTED &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) ==
        PackageManager.PERMISSION_GRANTED &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_ADVERTISE) ==
        PackageManager.PERMISSION_GRANTED
    } else {
      ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
        PackageManager.PERMISSION_GRANTED
    }
  }

  fun setLocalIdentity(username: String, keyBundleEnvelopeJson: String?) {
    localUsername = username
    localKeyBundleJson = keyBundleEnvelopeJson
  }

  fun getConnectedPeerIds(): List<String> = socketsByPeer.keys().toList()

  @SuppressLint("MissingPermission")
  fun startDiscovery(username: String, keyBundleEnvelopeJson: String?) {
    if (!isSupported()) {
      callbacks.onTransportError(TRANSPORT_NAME, "Bluetooth not supported on this device")
      return
    }
    val btAdapter = adapter
    if (btAdapter == null || !btAdapter.isEnabled) {
      callbacks.onTransportError(TRANSPORT_NAME, "Bluetooth is disabled")
      return
    }
    if (!hasBluetoothPermissions()) {
      callbacks.onTransportError(TRANSPORT_NAME, "Missing Bluetooth runtime permissions")
      return
    }

    setLocalIdentity(username, keyBundleEnvelopeJson)
    isDiscovering = true

    startRfcommServer(btAdapter)

    if (isBleSupported()) {
      // Advertise service UUID + compact username in service data (max ~12 bytes safe for legacy adv)
      leAdvertiser = btAdapter.bluetoothLeAdvertiser
      val settings = AdvertiseSettings.Builder()
        .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_BALANCED)
        .setConnectable(true)
        .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
        .build()

      val advDataBuilder = AdvertiseData.Builder()
        .setIncludeDeviceName(false)
        .addServiceUuid(SERVICE_PARCEL_UUID)

      val shortName = localUsername.toByteArray(Charsets.UTF_8).take(12).toByteArray()
      if (shortName.isNotEmpty()) {
        advDataBuilder.addServiceData(SERVICE_PARCEL_UUID, shortName)
      }

      try {
        leAdvertiser?.startAdvertising(settings, advDataBuilder.build(), advertiseCallback)
      } catch (e: Exception) {
        callbacks.onTransportError(TRANSPORT_NAME, "BLE startAdvertising error: ${e.message}")
      }

      // Scan filtered by chat-itE service UUID
      leScanner = btAdapter.bluetoothLeScanner
      val filter = ScanFilter.Builder()
        .setServiceUuid(SERVICE_PARCEL_UUID)
        .build()
      val scanSettings = ScanSettings.Builder()
        .setScanMode(ScanSettings.SCAN_MODE_BALANCED)
        .build()

      try {
        leScanner?.startScan(listOf(filter), scanSettings, scanCallback)
        callbacks.onTransportStateChanged(TRANSPORT_NAME, "discovering")
      } catch (e: Exception) {
        callbacks.onTransportError(TRANSPORT_NAME, "BLE startScan error: ${e.message}")
      }
    }
  }

  @SuppressLint("MissingPermission")
  fun stopDiscovery() {
    isDiscovering = false
    if (hasBluetoothPermissions()) {
      try {
        leScanner?.stopScan(scanCallback)
      } catch (_: Exception) {
      }
      try {
        leAdvertiser?.stopAdvertising(advertiseCallback)
      } catch (_: Exception) {
      }
    }
    callbacks.onTransportStateChanged(TRANSPORT_NAME, "stopped")
  }

  @SuppressLint("MissingPermission")
  fun connectPeer(macAddress: String) {
    val btAdapter = adapter
    if (btAdapter == null || !btAdapter.isEnabled) {
      callbacks.onTransportError(TRANSPORT_NAME, "Bluetooth is disabled")
      return
    }
    if (!hasBluetoothPermissions()) {
      callbacks.onTransportError(TRANSPORT_NAME, "Missing Bluetooth runtime permissions")
      return
    }

    scope.launch {
      try {
        val device = btAdapter.getRemoteDevice(macAddress)
        val socket = device.createInsecureRfcommSocketToServiceRecord(SERVICE_UUID)
        btAdapter.cancelDiscovery()
        socket.connect()
        handleConnectedSocket(macAddress, socket)
      } catch (e: Exception) {
        callbacks.onTransportError(TRANSPORT_NAME, "RFCOMM connect failed ($macAddress): ${e.message}")
      }
    }
  }

  fun sendPacket(peerUsernameOrMac: String, envelopeJson: String): Boolean {
    val socket = socketsByPeer[peerUsernameOrMac]
      ?: macToUsername[peerUsernameOrMac]?.let { socketsByPeer[it] }
      ?: return false

    if (!socket.isConnected) return false

    scope.launch {
      try {
        PacketFramer.writeFrame(socket.outputStream, envelopeJson)
      } catch (e: Exception) {
        callbacks.onTransportError(TRANSPORT_NAME, "BT send failed: ${e.message}")
        cleanupSocket(peerUsernameOrMac, socket)
      }
    }
    return true
  }

  fun destroy() {
    stopDiscovery()
    acceptJob?.cancel()
    try {
      serverSocket?.close()
    } catch (_: Exception) {
    }
    socketsByPeer.forEach { (key, socket) ->
      try {
        socket.close()
      } catch (_: Exception) {
      }
      callbacks.onPeerDisconnected(TRANSPORT_NAME, key)
    }
    socketsByPeer.clear()
    scope.cancel()
  }

  @SuppressLint("MissingPermission")
  private fun startRfcommServer(btAdapter: BluetoothAdapter) {
    if (acceptJob?.isActive == true) return
    acceptJob = scope.launch {
      try {
        val srv = btAdapter.listenUsingInsecureRfcommWithServiceRecord(SDP_NAME, SERVICE_UUID)
        serverSocket = srv
        while (isDiscovering) {
          val socket = srv.accept() ?: break
          val address = socket.remoteDevice?.address ?: "bt-peer-${System.currentTimeMillis()}"
          handleConnectedSocket(address, socket)
        }
      } catch (e: Exception) {
        if (isDiscovering) {
          callbacks.onTransportError(TRANSPORT_NAME, "RFCOMM accept loop error: ${e.message}")
        }
      }
    }
  }

  private fun handleConnectedSocket(initialMac: String, socket: BluetoothSocket) {
    var activeKey = initialMac
    socketsByPeer[activeKey] = socket
    callbacks.onPeerConnected(TRANSPORT_NAME, activeKey, initialMac)

    // Send local key_bundle envelope immediately on connect
    localKeyBundleJson?.let { bundleJson ->
      scope.launch {
        try {
          PacketFramer.writeFrame(socket.outputStream, bundleJson)
        } catch (_: Exception) {
        }
      }
    }

    scope.launch {
      try {
        val input = DataInputStream(socket.inputStream)
        while (socket.isConnected) {
          val frame = PacketFramer.readFrame(input) ?: break
          val sender = extractSenderUsername(frame)
          if (!sender.isNullOrBlank() && sender != activeKey) {
            socketsByPeer.remove(activeKey)
            macToUsername[initialMac] = sender
            activeKey = sender
            socketsByPeer[activeKey] = socket
            callbacks.onPeerConnected(TRANSPORT_NAME, activeKey, initialMac)
          }
          callbacks.onPacketReceived(TRANSPORT_NAME, activeKey, frame)
        }
      } catch (e: Exception) {
        callbacks.onTransportError(TRANSPORT_NAME, "BT read error: ${e.message}")
      } finally {
        cleanupSocket(activeKey, socket)
      }
    }
  }

  private fun extractSenderUsername(envelopeJson: String): String? {
    return try {
      JSONObject(envelopeJson).optString("from", "").ifBlank { null }
    } catch (_: Exception) {
      null
    }
  }

  private fun cleanupSocket(peerKey: String, socket: BluetoothSocket) {
    socketsByPeer.remove(peerKey, socket)
    try {
      socket.close()
    } catch (_: Exception) {
    }
    callbacks.onPeerDisconnected(TRANSPORT_NAME, peerKey)
  }
}
