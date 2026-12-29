package com.chatite.nativeengine

import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * 4-byte big-endian length-prefixed UTF-8 JSON framing.
 * Mirrors lib/protocol.ts (encodeFrame / FrameDecoder) byte-for-byte.
 */
object PacketFramer {
  const val MAX_FRAME_BYTES: Int = 10 * 1024 * 1024 // 10 MiB

  @Throws(IOException::class)
  fun writeFrame(output: OutputStream, jsonPayload: String) {
    val body = jsonPayload.toByteArray(Charsets.UTF_8)
    if (body.isEmpty() || body.size > MAX_FRAME_BYTES) {
      throw IOException("Frame size out of bounds: ${body.size} bytes")
    }
    val header = ByteBuffer.allocate(4)
      .order(ByteOrder.BIG_ENDIAN)
      .putInt(body.size)
      .array()

    synchronized(output) {
      output.write(header)
      output.write(body)
      output.flush()
    }
  }

  @Throws(IOException::class)
  fun readFrame(input: DataInputStream): String? {
    val header = ByteArray(4)
    try {
      input.readFully(header)
    } catch (_: EOFException) {
      return null
    }

    val length = ByteBuffer.wrap(header)
      .order(ByteOrder.BIG_ENDIAN)
      .int

    if (length <= 0 || length > MAX_FRAME_BYTES) {
      throw IOException("Invalid frame length: $length")
    }

    val body = ByteArray(length)
    input.readFully(body)
    return String(body, Charsets.UTF_8)
  }
}
