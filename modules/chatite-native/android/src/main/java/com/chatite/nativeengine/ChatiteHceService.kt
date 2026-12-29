package com.chatite.nativeengine

import android.nfc.cardemulation.HostApduService
import android.os.Bundle
import java.io.ByteArrayOutputStream

/**
 * Pure AOSP NFC Host Card Emulation (HCE) service for tap-to-pair key exchange.
 * Android Beam was removed in Android 10, so two devices running chat-itE exchange
 * signed PairingCard JSON directly over ISO-DEP APDUs using custom AID F043484154495445.
 */
class ChatiteHceService : HostApduService() {
  companion object {
    // 0xF0 + ASCII "CHATITE"
    val AID_BYTES = byteArrayOf(
      0xF0.toByte(), 0x43, 0x48, 0x41, 0x54, 0x49, 0x54, 0x45
    )

    val STATUS_OK = byteArrayOf(0x90.toByte(), 0x00.toByte())
    val STATUS_ERR = byteArrayOf(0x6F.toByte(), 0x00.toByte())
    val STATUS_INS_NOT_SUPPORTED = byteArrayOf(0x6D.toByte(), 0x00.toByte())

    const val CLA_CUSTOM: Byte = 0x80.toByte()
    const val INS_READ_CHUNK: Byte = 0xB0.toByte()
    const val INS_PUSH_CHUNK: Byte = 0xD0.toByte()
    private const val MAX_PUSH_BYTES = 4096

    @Volatile
    var activeCardBytes: ByteArray? = null

    @Volatile
    var onCardPushed: ((String) -> Unit)? = null
  }

  private val pushBuffer = ByteArrayOutputStream()

  override fun processCommandApdu(commandApdu: ByteArray?, extras: Bundle?): ByteArray {
    if (commandApdu == null || commandApdu.size < 4) return STATUS_ERR

    val cla = commandApdu[0]
    val ins = commandApdu[1]

    // 1. SELECT AID (00 A4 04 00 08 F043484154495445)
    if (cla == 0x00.toByte() && ins == 0xA4.toByte() && commandApdu.size >= 5) {
      val lc = commandApdu[4].toInt() and 0xFF
      if (commandApdu.size >= 5 + lc) {
        val aid = commandApdu.copyOfRange(5, 5 + lc)
        if (aid.contentEquals(AID_BYTES)) {
          pushBuffer.reset()
          return STATUS_OK
        }
      }
      return STATUS_ERR
    }

    // 2. READ CHUNK (80 B0 <offHi> <offLo> <maxLen>)
    if (cla == CLA_CUSTOM && ins == INS_READ_CHUNK && commandApdu.size >= 5) {
      val card = activeCardBytes ?: return STATUS_OK
      val offset = ((commandApdu[2].toInt() and 0xFF) shl 8) or (commandApdu[3].toInt() and 0xFF)
      val maxLen = (commandApdu[4].toInt() and 0xFF).let { if (it == 0) 200 else it }

      if (offset >= card.size) {
        return STATUS_OK
      }
      val end = minOf(card.size, offset + maxLen)
      val slice = card.copyOfRange(offset, end)
      return slice + STATUS_OK
    }

    // 3. PUSH CHUNK (80 D0 <isFinal: 0|1> 00 <len> <data>)
    if (cla == CLA_CUSTOM && ins == INS_PUSH_CHUNK && commandApdu.size >= 5) {
      val isFinal = commandApdu[2].toInt() == 1
      val len = commandApdu[4].toInt() and 0xFF
      if (commandApdu.size < 5 + len) return STATUS_ERR
      if (pushBuffer.size() + len > MAX_PUSH_BYTES) {
        pushBuffer.reset()
        return STATUS_ERR
      }
      pushBuffer.write(commandApdu, 5, len)
      if (isFinal) {
        val json = pushBuffer.toString(Charsets.UTF_8.name())
        pushBuffer.reset()
        onCardPushed?.invoke(json)
      }
      return STATUS_OK
    }

    return STATUS_INS_NOT_SUPPORTED
  }

  override fun onDeactivated(reason: Int) {
    pushBuffer.reset()
  }
}
