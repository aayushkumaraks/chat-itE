package com.chatite.nativeengine

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat

interface TransportCallbacks {
  fun onPeerDiscovered(transport: String, peerId: String, username: String, address: String)
  fun onPeerConnected(transport: String, peerId: String, address: String)
  fun onPeerDisconnected(transport: String, peerId: String)
  fun onPacketReceived(transport: String, fromPeer: String, envelopeJson: String)
  fun onTransportStateChanged(transport: String, state: String)
  fun onTransportError(transport: String, message: String)
}

/**
 * Android Foreground Service keeping Wi-Fi Direct and Bluetooth offline transports
 * active while chat-itE is backgrounded.
 */
class ChatiteTransportService : Service() {
  companion object {
    const val CHANNEL_ID = "chatite_p2p_channel"
    const val NOTIFICATION_ID = 49152

    @Volatile
    var isRunning: Boolean = false
      private set

    @Volatile
    var wifiDirectManager: WifiDirectManager? = null
      private set

    @Volatile
    var bluetoothManager: BluetoothTransportManager? = null
      private set

    @Volatile
    var smsManager: SmsTransportManager? = null
      private set

    @Volatile
    var activeCallbacks: TransportCallbacks? = null

    fun ensureManagers(context: Context, callbacks: TransportCallbacks) {
      activeCallbacks = callbacks
      val appCtx = context.applicationContext
      if (wifiDirectManager == null) {
        wifiDirectManager = WifiDirectManager(appCtx, delegatingCallbacks)
      }
      if (bluetoothManager == null) {
        bluetoothManager = BluetoothTransportManager(appCtx, delegatingCallbacks)
      }
      if (smsManager == null) {
        smsManager = SmsTransportManager(appCtx, delegatingCallbacks)
      }
    }

    private val delegatingCallbacks = object : TransportCallbacks {
      override fun onPeerDiscovered(transport: String, peerId: String, username: String, address: String) {
        activeCallbacks?.onPeerDiscovered(transport, peerId, username, address)
      }

      override fun onPeerConnected(transport: String, peerId: String, address: String) {
        activeCallbacks?.onPeerConnected(transport, peerId, address)
      }

      override fun onPeerDisconnected(transport: String, peerId: String) {
        activeCallbacks?.onPeerDisconnected(transport, peerId)
      }

      override fun onPacketReceived(transport: String, fromPeer: String, envelopeJson: String) {
        activeCallbacks?.onPacketReceived(transport, fromPeer, envelopeJson)
      }

      override fun onTransportStateChanged(transport: String, state: String) {
        activeCallbacks?.onTransportStateChanged(transport, state)
      }

      override fun onTransportError(transport: String, message: String) {
        activeCallbacks?.onTransportError(transport, message)
      }
    }

    fun start(context: Context) {
      val intent = Intent(context, ChatiteTransportService::class.java)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
    }

    fun stop(context: Context) {
      val intent = Intent(context, ChatiteTransportService::class.java)
      context.stopService(intent)
    }
  }

  override fun onCreate() {
    super.onCreate()
    isRunning = true
    createNotificationChannel()
    val notification = buildNotification("Offline transports active (Wi-Fi Direct / Bluetooth)")
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(
        NOTIFICATION_ID,
        notification,
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
          ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
          ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
        }
      )
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    return START_STICKY
  }

  override fun onDestroy() {
    isRunning = false
    wifiDirectManager?.destroy()
    wifiDirectManager = null
    bluetoothManager?.destroy()
    bluetoothManager = null
    smsManager?.destroy()
    smsManager = null
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun createNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(
        CHANNEL_ID,
        "chat-itE Offline Messaging",
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "Keeps Wi-Fi Direct and Bluetooth P2P transports ready in the background."
      }
      val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      mgr.createNotificationChannel(channel)
    }
  }

  private fun buildNotification(text: String): Notification {
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle("chat-itE")
      .setContentText(text)
      .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
      .setOngoing(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .build()
  }
}
