package com.chatite.nativeengine

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.telephony.SmsManager
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger

/**
 * Pure AOSP SMS transport manager for F-Droid builds (zero Google Play Services).
 * Sends compact `CE1:` encrypted envelopes via SmsManager and spools incoming
 * encrypted SMS received while the app process is closed/killed.
 */
class SmsTransportManager(
  private val context: Context,
  private val callbacks: TransportCallbacks
) {
  companion object {
    const val TRANSPORT_NAME = "sms"
    const val SMS_PREFIX = "CE1:"
    const val ACTION_SMS_SENT = "com.chatite.nativeengine.SMS_SENT"
    private const val PREFS_NAME = "chatite_sms_spool"
    private const val KEY_INBOX = "pending_sms_json"
    private const val MAX_SPOOLED_SMS = 100
    private val requestCodeSeq = AtomicInteger(1000)

    fun isTelephonySupported(context: Context): Boolean =
      context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)

    fun hasSmsPermissions(context: Context): Boolean {
      return ContextCompat.checkSelfPermission(context, Manifest.permission.SEND_SMS) ==
        PackageManager.PERMISSION_GRANTED &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.RECEIVE_SMS) ==
        PackageManager.PERMISSION_GRANTED
    }

    @Synchronized
    fun spoolIncomingSms(context: Context, phoneNumber: String, payload: String) {
      val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val existingRaw = prefs.getString(KEY_INBOX, "[]") ?: "[]"
      val arr = try {
        JSONArray(existingRaw)
      } catch (_: Exception) {
        JSONArray()
      }

      val entry = JSONObject().apply {
        put("phoneNumber", phoneNumber)
        put("payload", payload)
        put("receivedAt", System.currentTimeMillis())
      }
      arr.put(entry)

      // Cap spool size to avoid unbounded SharedPreferences growth
      val trimmed = if (arr.length() > MAX_SPOOLED_SMS) {
        val next = JSONArray()
        for (i in (arr.length() - MAX_SPOOLED_SMS) until arr.length()) {
          next.put(arr.get(i))
        }
        next
      } else {
        arr
      }

      prefs.edit().putString(KEY_INBOX, trimmed.toString()).apply()
    }

    @Synchronized
    fun drainSpooledSms(context: Context): List<Map<String, Any>> {
      val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val existingRaw = prefs.getString(KEY_INBOX, "[]") ?: "[]"
      prefs.edit().remove(KEY_INBOX).apply()

      val result = mutableListOf<Map<String, Any>>()
      try {
        val arr = JSONArray(existingRaw)
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          val phone = obj.optString("phoneNumber", "")
          val payload = obj.optString("payload", "")
          val receivedAt = obj.optLong("receivedAt", System.currentTimeMillis())
          if (payload.startsWith(SMS_PREFIX)) {
            result.add(
              mapOf(
                "phoneNumber" to phone,
                "payload" to payload,
                "receivedAt" to receivedAt.toDouble()
              )
            )
          }
        }
      } catch (_: Exception) {
      }
      return result
    }
  }

  private var sentReceiverRegistered = false

  private val sentReceiver = object : BroadcastReceiver() {
    override fun onReceive(ctx: Context?, intent: Intent?) {
      if (intent?.action != ACTION_SMS_SENT) return
      when (resultCode) {
        Activity.RESULT_OK -> {
          callbacks.onTransportStateChanged(TRANSPORT_NAME, "sent")
        }
        SmsManager.RESULT_ERROR_NO_SERVICE -> {
          callbacks.onTransportError(TRANSPORT_NAME, "SMS failed: no cellular service")
        }
        SmsManager.RESULT_ERROR_RADIO_OFF -> {
          callbacks.onTransportError(TRANSPORT_NAME, "SMS failed: cellular radio is off")
        }
        SmsManager.RESULT_ERROR_NULL_PDU -> {
          callbacks.onTransportError(TRANSPORT_NAME, "SMS failed: null PDU")
        }
        else -> {
          callbacks.onTransportError(TRANSPORT_NAME, "SMS failed (code $resultCode)")
        }
      }
    }
  }

  fun isSupported(): Boolean = isTelephonySupported(context)

  fun hasSmsPermissions(): Boolean = hasSmsPermissions(context)

  fun sendSms(phoneNumber: String, payloadText: String): Boolean {
    if (!isSupported()) {
      callbacks.onTransportError(TRANSPORT_NAME, "Telephony/SMS not supported on this device")
      return false
    }
    if (!hasSmsPermissions()) {
      callbacks.onTransportError(TRANSPORT_NAME, "Missing SEND_SMS / RECEIVE_SMS permissions")
      return false
    }
    val cleanNumber = phoneNumber.trim()
    if (cleanNumber.isEmpty() || !payloadText.startsWith(SMS_PREFIX)) {
      callbacks.onTransportError(TRANSPORT_NAME, "Invalid SMS destination or payload")
      return false
    }

    ensureSentReceiver()

    return try {
      val manager = getSmsManager()
      val parts = manager.divideMessage(payloadText)
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

      if (parts.size <= 1) {
        val sentIntent = PendingIntent.getBroadcast(
          context,
          requestCodeSeq.incrementAndGet(),
          Intent(ACTION_SMS_SENT).setPackage(context.packageName),
          flags
        )
        manager.sendTextMessage(cleanNumber, null, payloadText, sentIntent, null)
      } else {
        val sentIntents = ArrayList<PendingIntent>(parts.size)
        for (i in parts.indices) {
          sentIntents.add(
            PendingIntent.getBroadcast(
              context,
              requestCodeSeq.incrementAndGet(),
              Intent(ACTION_SMS_SENT).setPackage(context.packageName),
              flags
            )
          )
        }
        manager.sendMultipartTextMessage(cleanNumber, null, parts, sentIntents, null)
      }

      callbacks.onTransportStateChanged(TRANSPORT_NAME, "ready")
      true
    } catch (e: Exception) {
      callbacks.onTransportError(TRANSPORT_NAME, "SmsManager send failed: ${e.message}")
      false
    }
  }

  fun destroy() {
    if (sentReceiverRegistered) {
      try {
        context.unregisterReceiver(sentReceiver)
      } catch (_: Exception) {
      }
      sentReceiverRegistered = false
    }
  }

  private fun getSmsManager(): SmsManager {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      context.getSystemService(SmsManager::class.java)
    } else {
      @Suppress("DEPRECATION")
      SmsManager.getDefault()
    }
  }

  private fun ensureSentReceiver() {
    if (sentReceiverRegistered) return
    val filter = IntentFilter(ACTION_SMS_SENT)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.registerReceiver(sentReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      context.registerReceiver(sentReceiver, filter)
    }
    sentReceiverRegistered = true
  }
}
