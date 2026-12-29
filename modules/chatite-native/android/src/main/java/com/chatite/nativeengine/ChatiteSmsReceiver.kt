package com.chatite.nativeengine

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Telephony
import androidx.core.app.NotificationCompat

/**
 * Background BroadcastReceiver for incoming encrypted chat-itE SMS (`CE1:` prefix).
 * Regular SMS messages are completely ignored.
 * If the JS engine is active, delivers immediately; otherwise spools in SharedPreferences
 * and posts a low-intrusion notification so nothing is lost while the app is killed.
 */
class ChatiteSmsReceiver : BroadcastReceiver() {
  companion object {
    private const val NOTIF_CHANNEL_ID = "chatite_sms_channel"
    private const val NOTIF_ID = 49153
  }

  override fun onReceive(context: Context, intent: Intent?) {
    if (intent?.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return

    val messages = Telephony.Sms.Intents.getMessagesFromIntent(intent)
    if (messages.isNullOrEmpty()) return

    // Reassemble multipart SMS bodies per originating address in arrival order
    val grouped = LinkedHashMap<String, StringBuilder>()
    for (sms in messages) {
      val sender = sms.originatingAddress ?: continue
      val body = sms.messageBody ?: continue
      val builder = grouped.getOrPut(sender) { StringBuilder() }
      builder.append(body)
    }

    for ((senderPhone, bodyBuilder) in grouped) {
      val fullBody = bodyBuilder.toString().trim()
      if (!fullBody.startsWith(SmsTransportManager.SMS_PREFIX)) {
        continue
      }

      val active = ChatiteTransportService.activeCallbacks
      if (active != null) {
        active.onPacketReceived(SmsTransportManager.TRANSPORT_NAME, senderPhone, fullBody)
      } else {
        SmsTransportManager.spoolIncomingSms(context, senderPhone, fullBody)
        postIncomingSmsNotification(context, senderPhone)
      }
    }
  }

  private fun postIncomingSmsNotification(context: Context, senderPhone: String) {
    try {
      val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        ?: return
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val channel = NotificationChannel(
          NOTIF_CHANNEL_ID,
          "chat-itE Encrypted SMS",
          NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
          description = "Alerts when an encrypted emergency SMS arrives while chat-itE is closed."
        }
        mgr.createNotificationChannel(channel)
      }

      val notification = NotificationCompat.Builder(context, NOTIF_CHANNEL_ID)
        .setContentTitle("Encrypted SMS received")
        .setContentText("Open chat-itE to decrypt message from $senderPhone")
        .setSmallIcon(android.R.drawable.stat_notify_chat)
        .setAutoCancel(true)
        .setPriority(NotificationCompat.PRIORITY_DEFAULT)
        .build()

      mgr.notify(NOTIF_ID, notification)
    } catch (_: Exception) {
      // Missing POST_NOTIFICATIONS permission must never crash the receiver
    }
  }
}
