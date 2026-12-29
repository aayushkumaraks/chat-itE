# Chat-itE

Offline-first, end-to-end encrypted peer-to-peer (P2P) messenger built with **Expo SDK 52** and **pure AOSP Android native modules** — **zero Google Play Services**, **zero Firebase**, F-Droid ready.

## Features (MVP)

- **Offline-Capable End-to-End Encryption (`lib/crypto.ts`)**:
  - Ed25519 identity/signing keys + X25519 static/ephemeral key agreement (`@noble/curves`).
  - HKDF-SHA256 key derivation + XChaCha20-Poly1305 AEAD (`@noble/ciphers`) with canonical AAD binding.
  - Ed25519 signatures verified before decryption on all message and control envelopes.
  - Safety Number verification fingerprints for out-of-band MITM checks.
  - Chunked encrypted media transfers (64 KB chunks, per-chunk HKDF key, overall SHA-256 integrity).
  - Private keys stored via `expo-secure-store`.
- **SQLite Persistence & Offline Outbox (`lib/db.ts`)**:
  - Schema-versioned SQLite database via `expo-sqlite` (`identity`, `contacts`, `messages`, `outbox`, `seen_messages`, `media_transfers`, `settings`).
  - Numeric timestamp thread sorting, cross-transport deduplication, and automatic store-and-forward flush on reconnect.
- **Multi-Transport Router (`lib/transports/router.ts`)**:
  - Priority: **Wi-Fi Direct** → **Internet** → **Bluetooth** (respecting user toggles and failing over cleanly).
  - **Wi-Fi Direct (`WifiDirectManager.kt`)**: Pure AOSP `WifiP2pManager` + DNS-SD (`_chatite._tcp`) discovery + TCP length-prefixed framing (`:49152`).
  - **Bluetooth (`BluetoothTransportManager.kt`)**: BLE advertising/scanning for low-power discovery + Classic RFCOMM sockets for data/media.
  - **Internet (`lib/transports/internetTransport.ts`)**: WebRTC DataChannel P2P with resilient WebSocket signaling and opaque E2EE store-and-forward relay fallback.
  - **Android Foreground Service (`ChatiteTransportService.kt`)**: Keeps offline transports alive when backgrounded (`connectedDevice|dataSync`).
- **Multi-Hop DTN Mesh Relay (`lib/meshRelay.ts`)**:
  - Bounded store-and-forward SQLite cache (`mesh_bundles`, schema v3, priority-preserving eviction) relaying opaque E2EE text, location/SOS, and ACK envelopes across Wi-Fi Direct / BLE neighbors.
  - Loop-free (`seen_messages` + per-peer tracking), hop-capped (`maxHops = 5..8`), TTL-enforced, with **zero** plaintext exposure on relay nodes (`hop` stays outside AAD/Ed25519 signature).
  - Automatic **Internet Gateway Bridge**: nodes that regain Internet forward cached offline bundles to the zero-plaintext relay server.
- **NFC Tap-to-Pair, Spatial Radar & Pure-AOSP GPS/SOS (`ChatiteHceService.kt`, `NfcPairingManager.kt`, `LocationTransportManager.kt`, `UwbRangingManager.kt`)**:
  - Bidirectional ISO-DEP HCE + ReaderMode key exchange (`F043484154495445`) using Ed25519-signed `PairingCard` JSON (`lib/pairing.ts`) for anti-MITM verified contact pairing.
  - Pure-AOSP `android.location.LocationManager` GPS pins & **🆘 Emergency SOS** beacons (auto-falling back to encrypted `CE1:` SMS when offline; rendered as tappable `geo:` links for OsmAnd/Organic Maps).
  - Spatial Radar (`lib/spatialRadar.ts`, **Radar** tab) plotting UWB / BLE RSSI / GPS bearing peers with Point-to-Send alignment. Deliberately avoids `androidx.core:core-uwb` (which pulls Play Services) to stay 100% F-Droid clean.
- **Encrypted Background SMS Fallback (`SmsTransportManager.kt`, `ChatiteSmsReceiver.kt`, `lib/smsCodec.ts`)**:
  - Compact GSM-7 ASCII `CE1:` wire codec carrying X25519 + XChaCha20-Poly1305 + Ed25519 encrypted text messages and signed delivery ACKs (no media over SMS).
  - Full F-Droid background `SEND_SMS`, `RECEIVE_SMS`, `READ_SMS` integration with `SharedPreferences` spooling for messages arriving while the app is killed.
  - Opt-in auto-fallback toggle (default manual-send + always-on background-receive) so carrier SMS rates are never incurred unexpectedly.
  - Hardware features (`wifi.direct`, `bluetooth`, `bluetooth_le`, `telephony`) marked `android:required="false"`.

## Architecture

```
app/                         Expo Router UI (index, signup, home/{messages,contacts,settings}, chat/[contact])
components/MessageBubble.tsx Message bubble with transport badge, status, and image preview
lib/
  crypto.ts                  Pure-TS offline E2EE & chunked media crypto
  protocol.ts                WireEnvelope types & 4-byte length-prefixed FrameDecoder
  db.ts                      SQLite persistence, outbox, dedup & settings
  permissions.ts             Android runtime radio permissions helper
  ChatEngineContext.tsx      React context managing engine lifecycle
  transports/                WifiDirect, Bluetooth, Internet, and TransportRouter
modules/chatite-native/      Local AOSP Kotlin Expo Module (zero Play Services)
plugins/withChatiteAndroid.js Expo config plugin for manifest permissions & features
server/                      Self-hostable zero-plaintext WebSocket signaling & E2EE relay
fdroid/metadata.yml          F-Droid build metadata draft
__tests__/                   Jest test suite (crypto, protocol, sql.js DB, router, server)
```

## Quick Start

### 1. Install Dependencies
```bash
npm install
```

### 2. Run the Self-Hosted Signaling & E2EE Relay Server
```bash
npm run server
# Listens on ws://0.0.0.0:9000 by default (override with PORT / HOST env vars)
```

### 3. Typecheck & Run Tests
```bash
npm run typecheck
npm test -- --watchAll=false
```

### 4. Generate Android Project & Build APK
Requires **Java 21** and the **Android SDK** (`ANDROID_HOME`):
```bash
export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64
export ANDROID_HOME=$HOME/Android/Sdk
npm run prebuild:android
cd android && ./gradlew assembleDebug
```

## Planned Next Phases
- **Phase 2 (Completed):** Encrypted `SmsManager` background emergency fallback (F-Droid build).
- **Phase 3 (Completed):** NFC tap-to-pair key exchange (HCE + ReaderMode), AOSP UWB capability + Spatial Radar, and pure-AOSP GPS location/SOS pins.
- **Phase 4 (Completed):** Multi-hop store-and-forward DTN mesh gossip across BLE/Wi-Fi Direct + Internet Gateway Bridge.

## License
This project is licensed under the [MIT License](LICENSE).
