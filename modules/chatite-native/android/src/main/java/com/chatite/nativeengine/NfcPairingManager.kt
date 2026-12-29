package com.chatite.nativeengine

import android.app.Activity
import android.content.Context
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.tech.IsoDep
import java.io.ByteArrayOutputStream

/**
 * Pure AOSP NFC tap-to-pair manager combining Host Card Emulation (ChatiteHceService)
 * and ReaderMode (IsoDep) for bidirectional signed PairingCard exchange.
 */
class NfcPairingManager(
  private val context: Context,
  private val onCardReceived: (String) -> Unit,
  private val onError: (String) -> Unit
) {
  companion object {
    private const val CHUNK_SIZE = 200
    private val SELECT_APDU: ByteArray = byteArrayOf(
      0x00, 0xA4.toByte(), 0x04, 0x00,
      ChatiteHceService.AID_BYTES.size.toByte()
    ) + ChatiteHceService.AID_BYTES
  }

  private val nfcAdapter: NfcAdapter? = NfcAdapter.getDefaultAdapter(context)
  private var localCardBytes: ByteArray? = null

  fun isSupported(): Boolean = nfcAdapter != null

  fun isEnabled(): Boolean = nfcAdapter?.isEnabled == true

  fun startPairing(activity: Activity?, localCardJson: String): Boolean {
    val adapter = nfcAdapter
    if (adapter == null) {
      onError("NFC hardware not available on this device")
      return false
    }
    if (!adapter.isEnabled) {
      onError("NFC is turned off. Enable NFC in Android Settings.")
      return false
    }

    val bytes = localCardJson.toByteArray(Charsets.UTF_8)
    localCardBytes = bytes
    ChatiteHceService.activeCardBytes = bytes
    ChatiteHceService.onCardPushed = { cardJson ->
      onCardReceived(cardJson)
    }

    if (activity != null) {
      try {
        adapter.enableReaderMode(
          activity,
          { tag: Tag -> handleTag(tag) },
          NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK,
          null
        )
      } catch (e: Exception) {
        onError("Failed to enable NFC reader mode: ${e.message}")
      }
    }
    return true
  }

  fun stopPairing(activity: Activity?) {
    ChatiteHceService.activeCardBytes = null
    ChatiteHceService.onCardPushed = null
    localCardBytes = null
    if (activity != null) {
      try {
        nfcAdapter?.disableReaderMode(activity)
      } catch (_: Exception) {
      }
    }
  }

  private fun handleTag(tag: Tag) {
    val isoDep = IsoDep.get(tag) ?: return
    try {
      isoDep.connect()
      isoDep.timeout = 4000

      // 1. Select chat-itE HCE AID
      val selectResp = isoDep.transceive(SELECT_APDU)
      if (!isStatusOk(selectResp)) {
        return
      }

      // 2. Read peer's signed PairingCard in chunks
      val peerBytes = ByteArrayOutputStream()
      var offset = 0
      while (offset < 4096) {
        val readApdu = byteArrayOf(
          ChatiteHceService.CLA_CUSTOM,
          ChatiteHceService.INS_READ_CHUNK,
          ((offset shr 8) and 0xFF).toByte(),
          (offset and 0xFF).toByte(),
          CHUNK_SIZE.toByte()
        )
        val resp = isoDep.transceive(readApdu)
        if (!isStatusOk(resp)) break
        val payloadLen = resp.size - 2
        if (payloadLen <= 0) break
        peerBytes.write(resp, 0, payloadLen)
        offset += payloadLen
        if (payloadLen < CHUNK_SIZE) break
      }

      if (peerBytes.size() > 0) {
        onCardReceived(peerBytes.toString(Charsets.UTF_8.name()))
      }

      // 3. Push our signed PairingCard to the peer in chunks
      val ours = localCardBytes
      if (ours != null && ours.isNotEmpty()) {
        var pushOffset = 0
        while (pushOffset < ours.size) {
          val end = minOf(ours.size, pushOffset + CHUNK_SIZE)
          val chunk = ours.copyOfRange(pushOffset, end)
          val isFinal: Byte = if (end >= ours.size) 1 else 0
          val pushApdu = byteArrayOf(
            ChatiteHceService.CLA_CUSTOM,
            ChatiteHceService.INS_PUSH_CHUNK,
            isFinal,
            0x00,
            chunk.size.toByte()
          ) + chunk
          val resp = isoDep.transceive(pushApdu)
          if (!isStatusOk(resp)) break
          pushOffset = end
        }
      }
    } catch (e: Exception) {
      onError("NFC exchange error: ${e.message}")
    } finally {
      try {
        isoDep.close()
      } catch (_: Exception) {
      }
    }
  }

  private fun isStatusOk(resp: ByteArray?): Boolean {
    if (resp == null || resp.size < 2) return false
    return resp[resp.size - 2] == 0x90.toByte() && resp[resp.size - 1] == 0x00.toByte()
  }
}
