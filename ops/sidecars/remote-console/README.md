# Optional HTTPS console gateway

This directory serves the QQ Agent web console through an authenticated device session. The agent listens on the IPv4 loopback interface. Only the gateway accepts remote connections. The gateway uses Node.js built-ins and has no bot receiver or access to the agent database.

## Operation

Run `edge.mjs` with a separate unprivileged service account and a supported Node.js 22 runtime. Use HTTPS on a dedicated origin. The gateway expects a configured origin with its explicit port if nonstandard. The upstream listens on loopback port 3210. Keep that port private. Prevent the gateway account from reading the agent data directory, its logs and its environment.

| Environment variable | Setting |
| --- | --- |
| `STARDUST_ORIGIN` | Exact HTTPS origin without trailing slash |
| `STARDUST_KEY`, `STARDUST_CHAIN` | Absolute paths to the private key and certificate chain |
| `STARDUST_VERIFIER` | Owner-only file containing a verifier from `createAccess()` in `access.mjs` |
| `QQ_CONSOLE_SECRET` | Owner-only file containing the internal console credential that matches the agent |
| `STARDUST_DEVICE_DIRECTORY` | Persistent directory with mode 0700, owned by the web account |
| `STARDUST_CHALLENGE` | Optional HTTP-01 challenge directory |
| `STARDUST_RENEW` | Optional absolute path to the existing certificate refresh helper |

Deliver both credential files using a service credential store. Rotate the upstream credential on the agent and gateway together. Keep the user access code, verifier, certificate, device store, upstream secret, configuration files and runtime data outside version control. Changing the verifier or origin invalidates stored sessions. Closing the browser ends an ordinary session according to browser policy. A remembered device may stay signed in for up to 180 days. Use the exit menu to sign out the current device or revoke access for all devices.

Only a session with management permission can open the archive or operate the agent. Legacy statistics-only sessions require confirmation. Direct key display and changes to the local listener are reserved for local administration. A signed-in manager can read private messages and perform actions as the bot. Restrict access to trusted operators.

## Web delivery

The HTTPS listener negotiates HTTP/2 or HTTP/1.1. It supports Brotli and gzip for the fixed console document, JavaScript and CSS. Only content-addressed CSS can use a long-lived private cache. JavaScript keeps a single module URL and revalidates its ETag. The gateway leaves API data, uploads, media, byte ranges and the live event stream unchanged.

## Checks

Run `node --test` here. The suite uses disposable credentials and a loopback stub to test sign-in, expiry, revocation, event streams, request origin checks and local permissions. Test the deployed entry using HTTPS, view a conversation, and sign out. This does not require sending a message.
