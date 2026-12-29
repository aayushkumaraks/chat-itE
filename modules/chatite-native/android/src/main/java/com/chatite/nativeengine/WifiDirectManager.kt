package com.chatite.nativeengine

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.NetworkInfo
import android.net.wifi.WpsInfo
import android.net.wifi.p2p.WifiP2pConfig
import android.net.wifi.p2p.WifiP2pDevice
import android.net.wifi.p2p.WifiP2pDeviceList
import android.net.wifi.p2p.WifiP2pInfo
import android.net.wifi.p2p.WifiP2pManager
import android.net.wifi.p2p.nsd.WifiP2pDnsSdServiceInfo
import android.net.wifi.p2p.nsd.WifiP2pDnsSdServiceRequest
import android.os.Build
import android.os.Looper
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.DataInputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap

/**
 * Pure AOSP Wi-Fi Direct transport manager (zero Google Play Services).
 * - Advertises & discovers local DNS-SD service `_chatite._tcp`.
 * - Forms a Wi-Fi Direct group and exchanges 4-byte length-prefixed JSON envelopes over TCP :49152.
 */
class WifiDirectManager(
  private val context: Context,
  private val callbacks: TransportCallbacks
) {
  companion object {
    const val TRANSPORT_NAME = "wifi_direct"
    const val SERVICE_TYPE = "_chatite._tcp"
    const val SERVICE_INSTANCE = "ChatItE"
    const val TCP_PORT = 49152
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val wifiP2pManager: WifiP2pManager? =
    context.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager
  private var channel: WifiP2pManager.Channel? = null

  private var receiverRegistered = false
  private var discovering = false
  private var localUsername: String = ""
  private var localPubKeyShort: String = ""
  private var localKeyBundleJson: String? = null

  private var serverSocket: ServerSocket? = null
  private var serverJob: Job? = null

  private val discoveredServices = ConcurrentHashMap<String, String>() // deviceAddress -> username
  private val socketsByPeer = ConcurrentHashMap<String, Socket>()
  private val addressToUsername = ConcurrentHashMap<String, String>()
  private var lastConnectedAddress: String? = null

  private val receiver = object : BroadcastReceiver() {
    override fun onReceive(ctx: Context?, intent: Intent?) {
      when (intent?.action) {
        WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION -> {
          val state = intent.getIntExtra(WifiP2pManager.EXTRA_WIFI_STATE, -1)
          val enabled = state == WifiP2pManager.WIFI_P2P_STATE_ENABLED
          callbacks.onTransportStateChanged(TRANSPORT_NAME, if (enabled) "enabled" else "disabled")
        }

        WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION -> {
          if (hasWifiDirectPermission()) {
            requestPeersFallback()
          }
        }

        WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION -> {
          @Suppress("DEPRECATION")
          val networkInfo = intent.getParcelableExtra<NetworkInfo>(WifiP2pManager.EXTRA_NETWORK_INFO)
          if (networkInfo?.isConnected == true) {
            requestConnectionInfo()
          } else {
            closeAllSockets()
            callbacks.onTransportStateChanged(TRANSPORT_NAME, "disconnected")
          }
        }
      }
    }
  }

  fun isSupported(): Boolean =
    context.packageManager.hasSystemFeature(PackageManager.FEATURE_WIFI_DIRECT) && wifiP2pManager != null

  fun hasWifiDirectPermission(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      ContextCompat.checkSelfPermission(context, Manifest.permission.NEARBY_WIFI_DEVICES) ==
        PackageManager.PERMISSION_GRANTED
    } else {
      ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
        PackageManager.PERMISSION_GRANTED
    }
  }

  fun setLocalIdentity(username: String, pubKeyShort: String, keyBundleEnvelopeJson: String?) {
    localUsername = username
    localPubKeyShort = pubKeyShort
    localKeyBundleJson = keyBundleEnvelopeJson
  }

  fun getConnectedPeerIds(): List<String> = socketsByPeer.keys().toList()

  @SuppressLint("MissingPermission")
  fun startDiscovery(username: String, pubKeyShort: String, keyBundleEnvelopeJson: String?) {
    if (!isSupported()) {
      callbacks.onTransportError(TRANSPORT_NAME, "Wi-Fi Direct not supported on this device")
      return
    }
    if (!hasWifiDirectPermission()) {
      callbacks.onTransportError(TRANSPORT_NAME, "Missing NEARBY_WIFI_DEVICES / ACCESS_FINE_LOCATION permission")
      return
    }

    setLocalIdentity(username, pubKeyShort, keyBundleEnvelopeJson)
    ensureInitialized()
    discovering = true

    val mgr = wifiP2pManager ?: return
    val ch = channel ?: return

    val txtRecord = mapOf(
      "u" to localUsername.take(40),
      "k" to localPubKeyShort.take(32)
    )
    val serviceInfo = WifiP2pDnsSdServiceInfo.newInstance(SERVICE_INSTANCE, SERVICE_TYPE, txtRecord)

    mgr.clearLocalServices(ch, object : WifiP2pManager.ActionListener {
      override fun onSuccess() {
        mgr.addLocalService(ch, serviceInfo, object : WifiP2pManager.ActionListener {
          override fun onSuccess() {
            callbacks.onTransportStateChanged(TRANSPORT_NAME, "advertising")
          }

          override fun onFailure(reason: Int) {
            callbacks.onTransportError(TRANSPORT_NAME, "addLocalService failed: $reason")
          }
        })
      }

      override fun onFailure(reason: Int) {
        callbacks.onTransportError(TRANSPORT_NAME, "clearLocalServices failed: $reason")
      }
    })

    mgr.setDnsSdResponseListeners(
      ch,
      { instanceName, _, srcDevice ->
        if (instanceName.equals(SERVICE_INSTANCE, ignoreCase = true)) {
          val knownName = discoveredServices[srcDevice.deviceAddress] ?: srcDevice.deviceName
          callbacks.onPeerDiscovered(
            transport = TRANSPORT_NAME,
            peerId = srcDevice.deviceAddress,
            username = knownName,
            address = srcDevice.deviceAddress
          )
        }
      },
      { fullDomainName, record, srcDevice ->
        if (fullDomainName.contains(SERVICE_TYPE, ignoreCase = true)) {
          val peerUser = record["u"] ?: srcDevice.deviceName
          discoveredServices[srcDevice.deviceAddress] = peerUser
          callbacks.onPeerDiscovered(
            transport = TRANSPORT_NAME,
            peerId = srcDevice.deviceAddress,
            username = peerUser,
            address = srcDevice.deviceAddress
          )
        }
      }
    )

    val serviceRequest = WifiP2pDnsSdServiceRequest.newInstance()
    mgr.clearServiceRequests(ch, object : WifiP2pManager.ActionListener {
      override fun onSuccess() {
        mgr.addServiceRequest(ch, serviceRequest, object : WifiP2pManager.ActionListener {
          override fun onSuccess() {
            mgr.discoverServices(ch, object : WifiP2pManager.ActionListener {
              override fun onSuccess() {
                callbacks.onTransportStateChanged(TRANSPORT_NAME, "discovering")
              }

              override fun onFailure(reason: Int) {
                callbacks.onTransportError(TRANSPORT_NAME, "discoverServices failed: $reason")
                requestPeersFallback()
              }
            })
          }

          override fun onFailure(reason: Int) {
            callbacks.onTransportError(TRANSPORT_NAME, "addServiceRequest failed: $reason")
          }
        })
      }

      override fun onFailure(reason: Int) {
        callbacks.onTransportError(TRANSPORT_NAME, "clearServiceRequests failed: $reason")
      }
    })
  }

  @SuppressLint("MissingPermission")
  fun stopDiscovery() {
    discovering = false
    val mgr = wifiP2pManager ?: return
    val ch = channel ?: return
    if (hasWifiDirectPermission()) {
      mgr.stopPeerDiscovery(ch, null)
      mgr.clearServiceRequests(ch, null)
      mgr.clearLocalServices(ch, null)
    }
    callbacks.onTransportStateChanged(TRANSPORT_NAME, "stopped")
  }

  @SuppressLint("MissingPermission")
  fun connectPeer(deviceAddress: String) {
    if (!isSupported()) {
      callbacks.onTransportError(TRANSPORT_NAME, "Wi-Fi Direct not supported")
      return
    }
    if (!hasWifiDirectPermission()) {
      callbacks.onTransportError(TRANSPORT_NAME, "Missing Wi-Fi Direct permission")
      return
    }
    ensureInitialized()
    lastConnectedAddress = deviceAddress

    val config = WifiP2pConfig().apply {
      this.deviceAddress = deviceAddress
      wps.setup = WpsInfo.PBC
    }

    wifiP2pManager?.connect(channel, config, object : WifiP2pManager.ActionListener {
      override fun onSuccess() {
        callbacks.onTransportStateChanged(TRANSPORT_NAME, "connecting")
      }

      override fun onFailure(reason: Int) {
        callbacks.onTransportError(TRANSPORT_NAME, "connectPeer failed ($deviceAddress): $reason")
      }
    })
  }

  fun sendPacket(peerUsernameOrAddress: String, envelopeJson: String): Boolean {
    val socket = socketsByPeer[peerUsernameOrAddress]
      ?: addressToUsername[peerUsernameOrAddress]?.let { socketsByPeer[it] }
      ?: socketsByPeer.values.firstOrNull { !it.isClosed && it.isConnected }
      ?: return false

    if (socket.isClosed || !socket.isConnected) return false

    scope.launch {
      try {
        PacketFramer.writeFrame(socket.getOutputStream(), envelopeJson)
      } catch (e: Exception) {
        callbacks.onTransportError(TRANSPORT_NAME, "Send failed: ${e.message}")
        cleanupSocket(peerUsernameOrAddress, socket)
      }
    }
    return true
  }

  fun destroy() {
    stopDiscovery()
    closeAllSockets()
    serverJob?.cancel()
    try {
      serverSocket?.close()
    } catch (_: Exception) {
    }
    if (receiverRegistered) {
      try {
        context.unregisterReceiver(receiver)
      } catch (_: Exception) {
      }
      receiverRegistered = false
    }
    scope.cancel()
  }

  private fun ensureInitialized() {
    if (channel == null) {
      channel = wifiP2pManager?.initialize(context, Looper.getMainLooper(), null)
    }
    if (!receiverRegistered) {
      val filter = IntentFilter().apply {
        addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION)
        addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION)
        addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION)
        addAction(WifiP2pManager.WIFI_P2P_THIS_DEVICE_CHANGED_ACTION)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        context.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
      } else {
        context.registerReceiver(receiver, filter)
      }
      receiverRegistered = true
    }
  }

  @SuppressLint("MissingPermission")
  private fun requestPeersFallback() {
    val mgr = wifiP2pManager ?: return
    val ch = channel ?: return
    mgr.requestPeers(ch) { peers: WifiP2pDeviceList? ->
      peers?.deviceList?.forEach { device: WifiP2pDevice ->
        val knownName = discoveredServices[device.deviceAddress] ?: device.deviceName
        callbacks.onPeerDiscovered(
          transport = TRANSPORT_NAME,
          peerId = device.deviceAddress,
          username = knownName,
          address = device.deviceAddress
        )
      }
    }
  }

  private fun requestConnectionInfo() {
    val mgr = wifiP2pManager ?: return
    val ch = channel ?: return
    mgr.requestConnectionInfo(ch) { info: WifiP2pInfo? ->
      if (info == null || !info.groupFormed) return@requestConnectionInfo
      if (info.isGroupOwner) {
        startGroupOwnerServer()
      } else {
        val ownerIp = info.groupOwnerAddress?.hostAddress ?: return@requestConnectionInfo
        connectToGroupOwner(ownerIp)
      }
    }
  }

  private fun startGroupOwnerServer() {
    if (serverJob?.isActive == true) return
    serverJob = scope.launch {
      try {
        val srv = ServerSocket()
        srv.reuseAddress = true
        srv.bind(InetSocketAddress(TCP_PORT))
        serverSocket = srv
        callbacks.onTransportStateChanged(TRANSPORT_NAME, "connected_owner")

        while (!srv.isClosed) {
          val client = srv.accept()
          val initialKey = client.inetAddress?.hostAddress ?: "wifi-peer-${System.currentTimeMillis()}"
          handleConnectedSocket(initialKey, client)
        }
      } catch (e: Exception) {
        if (discovering) {
          callbacks.onTransportError(TRANSPORT_NAME, "ServerSocket error: ${e.message}")
        }
      }
    }
  }

  private fun connectToGroupOwner(ownerIp: String) {
    scope.launch {
      try {
        val socket = Socket()
        socket.connect(InetSocketAddress(ownerIp, TCP_PORT), 8000)
        callbacks.onTransportStateChanged(TRANSPORT_NAME, "connected_client")
        handleConnectedSocket(lastConnectedAddress ?: ownerIp, socket)
      } catch (e: Exception) {
        callbacks.onTransportError(TRANSPORT_NAME, "Client connect failed ($ownerIp): ${e.message}")
      }
    }
  }

  private fun handleConnectedSocket(initialPeerKey: String, socket: Socket) {
    var activeKey = initialPeerKey
    socketsByPeer[activeKey] = socket
    callbacks.onPeerConnected(TRANSPORT_NAME, activeKey, activeKey)

    // Immediately send local key_bundle envelope if configured
    localKeyBundleJson?.let { bundleJson ->
      scope.launch {
        try {
          PacketFramer.writeFrame(socket.getOutputStream(), bundleJson)
        } catch (_: Exception) {
        }
      }
    }

    scope.launch {
      try {
        val input = DataInputStream(socket.getInputStream())
        while (!socket.isClosed) {
          val frame = PacketFramer.readFrame(input) ?: break
          val sender = extractSenderUsername(frame)
          if (!sender.isNullOrBlank() && sender != activeKey) {
            socketsByPeer.remove(activeKey)
            addressToUsername[initialPeerKey] = sender
            activeKey = sender
            socketsByPeer[activeKey] = socket
            callbacks.onPeerConnected(TRANSPORT_NAME, activeKey, initialPeerKey)
          }
          callbacks.onPacketReceived(TRANSPORT_NAME, activeKey, frame)
        }
      } catch (e: Exception) {
        callbacks.onTransportError(TRANSPORT_NAME, "Socket read error: ${e.message}")
      } finally {
        cleanupSocket(activeKey, socket)
      }
    }
  }

  private fun extractSenderUsername(envelopeJson: String): String? {
    return try {
      val obj = JSONObject(envelopeJson)
      obj.optString("from", "").ifBlank { null }
    } catch (_: Exception) {
      null
    }
  }

  private fun cleanupSocket(peerKey: String, socket: Socket) {
    socketsByPeer.remove(peerKey, socket)
    try {
      socket.close()
    } catch (_: Exception) {
    }
    callbacks.onPeerDisconnected(TRANSPORT_NAME, peerKey)
  }

  private fun closeAllSockets() {
    socketsByPeer.forEach { (key, socket) ->
      try {
        socket.close()
      } catch (_: Exception) {
      }
      callbacks.onPeerDisconnected(TRANSPORT_NAME, key)
    }
    socketsByPeer.clear()
  }
}
