# Security Policy

## Architecture & Privacy Guarantees

Trans is designed as a purely local, offline-first web application:

- **Zero network / zero cloud**: Application logic makes zero outbound `fetch`, `XHR`, `WebSocket`, `EventSource`, or beacon requests. No backend servers, accounts, analytics, or third-party CDNs are used.
- **Optional end-to-end encryption**: Sensitive payloads can be protected with a sender-chosen passphrase using WebCrypto **PBKDF2-SHA256** key derivation and **AES-256-GCM** authenticated encryption inside the `SD3` envelope.
- **Input & decompression hardening**:
  - Streaming decompression size caps (`16 MiB` default across deflate, Brotli `DecompressStream`, and `jpegxl/jpeg` restore) protect against zip/decompression bombs.
  - Multi-file ZIP extraction limits total uncompressed size and file count, and strips path traversal segments (`..`).
  - Every decoded payload is verified against its trailing 32-byte **SHA-256** digest and length header.

## Threat Model Reminders

- **Line-of-sight optical broadcast**: Optical QR streams are visible on screen. Anyone within line-of-sight with a camera can capture the frames. Always enable passphrase encryption when sending secrets.

## Reporting a Vulnerability

If you discover a security issue (such as a cryptographic flaw, decompression bypass, archive extraction vulnerability, or XSS/injection bug), please **do not** open a public issue with exploit details.

Instead, report it privately via GitHub Security Advisories:

- <https://github.com/lesliechowsh/trans/security/advisories/new>

Please include a clear description, reproduction steps, and affected commit or file paths.
