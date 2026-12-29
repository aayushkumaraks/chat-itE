# Chat-itE

![AOSP Only](https://img.shields.io/badge/Android-Pure_AOSP-30d158)
![Play Services](https://img.shields.io/badge/Google_Play_Services-None-0a84ff)
![F-Droid Ready](https://img.shields.io/badge/F--Droid-Ready-1976d2)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)

Offline-first, end-to-end encrypted peer-to-peer (P2P) messenger built with **Expo SDK 52** and **pure AOSP Android native Kotlin modules** — **zero Google Play Services**, **zero Firebase**, **zero `androidx.core:core-uwb`**.

Messages, images, GPS pins, and emergency SOS alerts automatically flow over whichever radio is available — from high-speed Wi-Fi Direct down to multi-hop Bluetooth mesh and encrypted cellular SMS.

---

## System Architecture & Transport Priority

```mermaid
flowchart TD
    UI["Expo Router UI (Messages / Contacts / Radar / Chat / Settings)"]
    CTX["ChatEngineContext"]
    E2EE["E2EE Engine (X25519 + HKDF-SHA256 + XChaCha20-Poly1305 + Ed25519)"]
    DB["SQLite v3 (identity / contacts / messages / outbox / seen_messages / mesh_bundles / media_transfers / settings)"]
    ROUTER["TransportRouter (Deduplication + Failover + Outbox Flush)"]

    UI --> CTX
    CTX --> E2EE
    CTX --> DB
    CTX --> ROUTER

    ROUTER --> WD["1. Wi-Fi Direct (WifiP2pManager + TCP :49152)"]
    ROUTER --> NET["2. Internet (WebRTC DataChannel + WS Relay)"]
    ROUTER --> BT["3. Bluetooth (BLE Discovery + Classic RFCOMM)"]
    ROUTER --> MESH["4. DTN Multi-Hop Mesh (mesh_bundles Gossip + Gateway)"]
    ROUTER --> SMS["5. Encrypted SMS Fallback (F-Droid SmsManager CE1:)"]

    subgraph SENSORS["Discovery, Pairing & Spatial Sensors"]
        NFC["NFC Tap-to-Pair (HCE + ReaderMode)"]
        UWB["UWB Capability Detection (Pure AOSP)"]
        GPS["GPS / Emergency SOS (LocationManager)"]
    end

    SENSORS --> CTX
```

---

## Network Methods at a Glance

| Method | Android / Library API | Needs Internet? | Payloads Supported | Range / Speed | Role in Chat-itE |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **Wi-Fi Direct** | `WifiP2pManager` + DNS-SD (`_chatite._tcp`) | No | Text, Media, Location/SOS, Mesh, ACKs | ~50-100m / High | **Primary offline transport** for fast chat & bulk media |
| **Internet** | WebRTC DataChannel + `ws` Relay Server | Yes | Text, Media, Location/SOS, ACKs, Key Lookup | Global / High | Online P2P messaging + zero-plaintext store-and-forward |
| **Bluetooth** | BLE Scan/Advertise + Classic RFCOMM | No | Text, Media, Location/SOS, Mesh, ACKs | ~10-50m / Medium | Always-on low-power offline discovery & messaging |
| **DTN Mesh Relay** | SQLite `mesh_bundles` over Wi-Fi Direct / BLE | No | Text, Location/SOS, ACKs (no bulk media) | Multi-hop (up to 8) | Carries opaque E2EE packets across disconnected phones |
| **Cellular SMS** | `SmsManager` + `ChatiteSmsReceiver` (`CE1:`) | No (cellular only) | Text, Location/SOS, ACKs (GSM-7 compact) | Carrier coverage / Low | Emergency fallback (opt-in auto, manual send, F-Droid) |
| **NFC** | `HostApduService` + `enableReaderMode` | No | Ed25519-signed `PairingCard` JSON | < 4 cm / Instant | One-tap anti-MITM key exchange & verified contacts |
| **UWB** | `android.hardware.uwb` + `UWB_RANGING` | No | Ranging (distance + angle) | Room scale / cm-level | Spatial Radar & Point-to-Send (graceful BLE/GPS fallback) |
| **GPS / GNSS** | `android.location.LocationManager` | No | Encrypted `LocationPayload` / SOS pin | Global (receive-only) | Offline location sharing, SOS beacons & radar bearing |

---

## How Each Network Method Works

### 1. Wi-Fi Direct (`WifiDirectManager.kt`)

No router or mobile data required. Both phones advertise and discover `_chatite._tcp` via DNS-SD, form a Wi-Fi Direct group, and exchange 4-byte length-prefixed JSON envelopes (`PacketFramer.kt`) over TCP port `49152`.

```mermaid
sequenceDiagram
    participant A as Phone A (Client)
    participant B as Phone B (Group Owner)

    Note over A,B: Both advertise & discover DNS-SD "_chatite._tcp"
    A->>B: Wi-Fi Direct P2P connect (PBC)
    Note over B: Starts TCP ServerSocket on :49152
    A->>B: TCP connect to Group Owner IP :49152
    A->>B: Signed key_bundle (4-byte length-prefixed frame)
    B->>A: Signed key_bundle (4-byte length-prefixed frame)
    A->>B: E2EE text / 64 KB chunked media frames
    B->>A: Signed delivery ACK
```

---

### 2. Internet — WebRTC P2P + Zero-Plaintext Relay (`internetTransport.ts`, `server/`)

When online, clients register public key bundles with the self-hostable WebSocket server (`server/signalingServer.ts`). Messages prefer direct WebRTC DataChannels (NAT traversal via STUN) and transparently fall back to opaque E2EE relay + bounded 7-day offline buffering. The server **never** sees plaintext or private keys.

```mermaid
sequenceDiagram
    participant A as Alice
    participant S as Self-Hosted WS Server
    participant B as Bob

    A->>S: register (username + ed25519Pub + x25519Pub)
    B->>S: register (username + ed25519Pub + x25519Pub)
    A->>S: lookup "bob"
    S-->>A: lookup_result (Bob's keyBundle + online status)

    alt Direct WebRTC Path Open
        A->>S: WebRTC SDP offer / ICE candidates
        S-->>B: Forward signaling
        B->>S: WebRTC SDP answer / ICE candidates
        S-->>A: Forward signaling
        A->>B: Direct P2P E2EE DataChannel
    else NAT Blocked or Bob Offline
        A->>S: relay (opaque WireEnvelope)
        Note over S: Delivers live if online, or buffers offline (max 200/user, 7d TTL)
        S-->>B: Deliver opaque WireEnvelope on reconnect
    end
```

---

### 3. Bluetooth — BLE Discovery + Classic RFCOMM (`BluetoothTransportManager.kt`)

Low-power BLE advertising and scanning find nearby Chat-itE peers using a fixed service UUID (`0000c4a7-0000-1000-8000-00805f9b34fb`). Once discovered, data flows over a framed Classic RFCOMM socket, surviving backgrounding inside `ChatiteTransportService`.

```mermaid
flowchart LR
    subgraph A["Phone A"]
        BLE_A["BLE Advertiser (Service UUID + short username)"]
        RF_A["RFCOMM Socket + PacketFramer"]
    end
    subgraph B["Phone B"]
        BLE_B["BLE Scanner (SCAN_MODE_BALANCED)"]
        RF_B["RFCOMM ServerSocket"]
    end

    BLE_A -- "1. Low-power beacon" --> BLE_B
    BLE_B -- "2. onPeerDiscovered (MAC + name)" --> RF_B
    RF_A <-- "3. Bidirectional framed E2EE stream" --> RF_B
```

---

### 4. Cellular SMS Emergency Fallback — F-Droid (`lib/smsCodec.ts`, `SmsTransportManager.kt`, `ChatiteSmsReceiver.kt`)

When Wi-Fi Direct, Internet, and Bluetooth are all unavailable, short E2EE texts, GPS/SOS pins, and signed ACKs are packed into a compact strictly GSM-7 ASCII string prefixed with `CE1:` (no Unicode penalty, max 6 segments). Bulk media is never sent over SMS.

- **Sending:** Disabled for auto-fallback by default to prevent surprise carrier charges; users can tap **Send SMS** manually in Chat, opt in to **Auto-Fallback** in Settings, or trigger an **Emergency SOS Pin** (which auto-allows SMS).
- **Receiving in background:** `ChatiteSmsReceiver` intercepts only `CE1:` SMS (regular SMS is untouched), reassembles multipart segments, delivers immediately if the app is active, or spools in `SharedPreferences` (cap 100) and posts a notification if the app is killed.

```mermaid
sequenceDiagram
    participant A as Alice (No Data / No Local Peer)
    participant C as Cellular Network (SMS)
    participant R as Bob ChatiteSmsReceiver
    participant S as Bob SharedPreferences Spool
    participant App as Bob Chat-itE App

    A->>A: Encrypt & pack into compact GSM-7 "CE1:..."
    A->>C: SmsManager send (single or multipart)
    C->>R: SMS_RECEIVED broadcast
    R->>R: Reassemble parts & filter "CE1:" prefix
    alt App Process Active
        R->>App: onPacketReceived("sms", phone, "CE1:...")
    else App Closed / Killed
        R->>S: spoolIncomingSms(phone, "CE1:...")
        R-->>App: Post "Encrypted SMS received" notification
        App->>S: drainPendingSmsInbox() on next launch
    end
    App->>App: Decode, verify Ed25519 sig & decrypt
    App->>C: Send signed "CE1:..." delivery ACK
```

---

### 5. Multi-Hop DTN Mesh & Internet Gateway Bridge (`lib/meshRelay.ts`)

If Alice cannot reach Charlie directly, nearby Chat-itE phones act as blind **Delay-Tolerant Networking (DTN)** couriers. Relay nodes cache opaque E2EE envelopes in SQLite (`mesh_bundles`, bounded priority eviction keeping SOS > text > ACK), enforce hop caps (`maxHops = 5..8`) and TTLs, suppress loops via `seen_messages`, and bridge cached bundles to the Internet relay server whenever any carrier phone regains connectivity.

Because `hop` is excluded from AAD and Ed25519 signatures, intermediate couriers **cannot** read or tamper with messages.

```mermaid
flowchart LR
    A["Alice (Offline)"] -- "1. Bluetooth (hop 0 to 1)" --> B["Relay Bob (Blind Cache: mesh_bundles)"]
    B -- "2a. Walks near Charlie (Wi-Fi Direct, hop 1 to 2)" --> C["Charlie (Decrypts & Verifies)"]
    C -. "3. Signed ACK carried back" .-> B
    B -. "4. ACK delivered to Alice" .-> A

    B -- "2b. Internet Gateway Bridge (when online)" --> S["Self-Hosted WS Relay Server"]
    S -- "5. Delivered on reconnect" --> D["Dave (Remote User)"]
```

---

### 6. NFC Tap-to-Pair (`ChatiteHceService.kt`, `NfcPairingManager.kt`, `lib/pairing.ts`)

Android Beam was removed in Android 10, so Chat-itE implements bidirectional ISO-DEP exchange using **Host Card Emulation (HCE)** + **ReaderMode** on custom AID `F043484154495445` (`0xF0` + `"CHATITE"`). One tap exchanges Ed25519-signed `PairingCard` JSON (keys + optional phone number / BT / Wi-Fi Direct address) and immediately marks contacts as **Verified** (anti-MITM).

```mermaid
sequenceDiagram
    participant A as Phone A (ReaderMode)
    participant B as Phone B (HCE Service)

    A->>B: SELECT AID (00 A4 04 00 08 F043484154495445)
    B-->>A: 90 00 (OK)
    loop 200-byte chunks
        A->>B: READ CHUNK (80 B0 offset)
        B-->>A: Bob's signed PairingCard + 90 00
    end
    loop 200-byte chunks
        A->>B: PUSH CHUNK (80 D0 isFinal + data)
        B-->>A: 90 00 (OK)
    end
    Note over A,B: Both verify Ed25519 sig & save contact as Verified
```

---

### 7. UWB Spatial Radar & Pure-AOSP GPS / SOS (`UwbRangingManager.kt`, `LocationTransportManager.kt`, `lib/spatialRadar.ts`)

To stay 100% F-Droid clean, Chat-itE **deliberately avoids** Google's `FusedLocationProviderClient` and `androidx.core:core-uwb` (which transitively pulls Play Services). Instead:

- **GPS / SOS:** Uses `android.location.LocationManager` directly. Emergency **SOS pins** automatically allow `CE1:` SMS fallback when offline and render as tappable `geo:lat,lon` links for FOSS maps (OsmAnd / Organic Maps).
- **Spatial Radar (`Radar` tab):** `SpatialRadarTracker` fuses available ranging sources with strict precision precedence (`UWB` > `BLE RSSI` > `GPS bearing`) and highlights the closest aligned peer for **Point-to-Send**.

```mermaid
flowchart LR
    UWB["UWB Hardware (android.hardware.uwb)"] --> TRACK["SpatialRadarTracker (UWB > BLE > GPS)"]
    BLE["BLE RSSI Distance Estimate"] --> TRACK
    GPS["Pure-AOSP LocationManager (GPS Pins)"] --> TRACK

    TRACK --> RADAR["Radar Tab (Concentric Plot + Point-to-Send)"]
    GPS --> SOS["Emergency SOS Pin (Auto-allows CE1: SMS)"]
    SOS --> MAPS["FOSS Maps Intent (geo:lat,lon)"]
```

---

## End-to-End Encryption Pipeline (`lib/crypto.ts`)

Every message, location pin, and media descriptor uses the exact same offline-capable cryptographic pipeline — recipients do **not** need to be online when you encrypt a message.

```mermaid
flowchart LR
    MSG["Plaintext (text / location / media descriptor)"]
    KEYS["X25519 (Ephemeral + Sender Static) x Recipient Static"]
    HKDF["HKDF-SHA256 (salt: messageId, info: chatite-e2ee-v1)"]
    AEAD["XChaCha20-Poly1305 (24B random nonce + AAD: v|id|from|to|ts|kind)"]
    SIG["Ed25519 Sign SHA-256(AAD || ephPub || nonce || ciphertext)"]
    ENV["WireEnvelope (hop stays mutable outside signature for DTN mesh)"]

    KEYS --> HKDF
    HKDF --> AEAD
    MSG --> AEAD
    AEAD --> SIG
    SIG --> ENV
```

- **Private keys** are stored locally via `expo-secure-store`.
- **Media files** are encrypted in 64 KB chunks, each with a per-chunk HKDF key, and verified with an overall **SHA-256** digest on reassembly.
- **Safety Numbers** are derived symmetrically from `SHA-256(sorted(ed25519PubA, ed25519PubB))` for out-of-band verification.
- On receive, the **Ed25519 signature is verified before decryption**.

---

## Repository Structure

```text
app/                          Expo Router UI
  index.tsx                   Splash & returning-user route hydration
  signup.tsx                  Offline Ed25519 + X25519 identity creation
  home/
    _layout.tsx               4 tabs: Messages, Contacts, Radar, Settings
    messages.tsx              SQLite thread previews (numeric sort + transport badges)
    contacts.tsx              Nearby Wi-Fi Direct/BT peers, server lookup, offline card, SMS phone #
    radar.tsx                 NFC tap-to-pair, Spatial Radar plot, Point-to-Send, capabilities grid
    settings.tsx              Transport toggles, SMS auto-fallback, DTN mesh/gateway toggles, relay URL
  chat/[contact].tsx          Offline-queued chat, image attachments, Location/SOS pin, manual SMS bar
components/MessageBubble.tsx  Text, decrypted image, Location & red SOS geo: cards, ACK status
lib/
  crypto.ts                   Pure-TS offline E2EE & chunked media crypto
  protocol.ts                 WireEnvelope types, LocationPayload, FrameDecoder
  db.ts                       SQLite schema v3 (contacts+phone, outbox, seen_messages, mesh_bundles)
  smsCodec.ts                 Compact GSM-7 CE1: SMS codec (text, location/SOS, ACK)
  pairing.ts                  Ed25519-signed NFC PairingCard codec
  spatialRadar.ts             Haversine, bearing, RSSI distance & SpatialRadarTracker
  meshRelay.ts                Bounded DTN store-and-forward engine & Internet gateway bridge
  permissions.ts              Android runtime radio, SMS, location & UWB permission helpers
  ChatEngineContext.tsx       Central engine lifecycle & reactive React hooks
  transports/                 wifiDirect, bluetooth, internet, sms, and TransportRouter
modules/chatite-native/       Local pure-AOSP Kotlin Expo Module (zero Play Services)
  android/src/main/java/com/chatite/nativeengine/
    PacketFramer.kt           4-byte big-endian length-prefixed framing
    WifiDirectManager.kt      WifiP2pManager + DNS-SD + TCP :49152
    BluetoothTransportManager.kt BLE discovery + Classic RFCOMM
    SmsTransportManager.kt    SmsManager sender + SharedPreferences spool
    ChatiteSmsReceiver.kt     Background BROADCAST_SMS receiver for CE1:
    ChatiteHceService.kt      ISO 7816-4 HostApduService (AID F043484154495445)
    NfcPairingManager.kt      NFC HCE + ReaderMode exchange
    LocationTransportManager.kt Pure-AOSP android.location.LocationManager
    UwbRangingManager.kt      Pure-AOSP UWB capability detection & hooks
    ChatiteTransportService.kt Foreground Service (connectedDevice|dataSync)
    ChatiteNativeModule.kt    Expo Module bridge
plugins/withChatiteAndroid.js Config plugin (permissions + optional uses-feature entries)
server/                       Self-hostable zero-plaintext WebSocket signaling & E2EE relay
fdroid/metadata.yml           F-Droid reproducible build metadata draft
__tests__/                    10 Jest suites (51 tests)
```

---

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

Latest verification: **0 TypeScript errors** and **10/10 test suites (51/51 tests) passing** — covering E2EE crypto, framing, SQLite `v1→v2→v3` migrations, transport priority/failover, live WebSocket relay + offline queue, `CE1:` SMS codec & background spool, signed NFC pairing cards, spatial radar math, and 3-node multi-hop DTN mesh + Internet gateway bridge.

### 4. Generate Android Project & Build APK (AOSP / F-Droid)
Requires **Java 21** and the **Android SDK** (`ANDROID_HOME`):
```bash
export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64
export ANDROID_HOME=$HOME/Android/Sdk
npm run prebuild:android
cd android && ./gradlew assembleDebug
```

All hardware features (`wifi.direct`, `bluetooth`, `bluetooth_le`, `telephony`, `nfc`, `nfc.hce`, `uwb`, `location.gps`) are marked `android:required="false"`, so devices missing any radio can still install and gracefully use the remaining transports.

---

## Project Roadmap

- [x] **Phase 1 (MVP):** Offline E2EE, SQLite, Internet (WebRTC + WS relay), Wi-Fi Direct, Bluetooth (BLE + RFCOMM), Foreground Service
- [x] **Phase 2:** Compact `CE1:` encrypted background SMS fallback (F-Droid `SmsManager` + `ChatiteSmsReceiver`)
- [x] **Phase 3:** NFC tap-to-pair (HCE + ReaderMode), Spatial Radar / AOSP UWB capability, pure-AOSP GPS & Emergency SOS pins
- [x] **Phase 4:** Multi-hop store-and-forward DTN mesh gossip + Internet Gateway Bridge

## License

This project is licensed under the [MIT License](LICENSE).
