# Memory Mesh — SMS Bridge (`packages/sms-bridge`)

Lightweight Python 3 standard-library daemon that polls a local 4G/LTE USB dongle / MiFi HTTP gateway for incoming SMS messages and forwards them to the Memory Hub (`POST /api/sms/inbound`) with optional email notifications.

## Features
- **Zero external dependencies**: Uses only Python 3 standard library (`urllib`, `json`, `hashlib`, state tracking).
- **Idempotent ingestion**: Deduplicates messages by content hash and retries transient hub errors.
- **Strict security boundary**: Read-only forwarding; does not send or delete SMS messages. OTP codes are masked in search/recent views on the hub side and expire automatically.

## Quick Start
1. Copy the example config next to `sms_bridge.py`:
   ```bash
   cp sms_bridge.example.json sms_bridge.json
   ```
2. Edit `sms_bridge.json` with your local gateway IP(s), hub endpoint (`hub_url`), and scoped `hub_token` (`sms:bridge` scope). Never commit `sms_bridge.json`.
3. Verify syntax and run:
   ```bash
   python3 -m py_compile sms_bridge.py
   python3 sms_bridge.py
   ```

## License
Apache-2.0 — see root [`LICENSE`](../../LICENSE).
