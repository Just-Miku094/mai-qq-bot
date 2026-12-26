# QQ Agent Architecture

## Runtime Topology

QQ Agent is a modular Node.js monolith. The OneBot implementation is an
independently managed service. DeepSeek Harness and the legacy Bridge are not in
the message-processing path.

```text
QQ client
  -> external OneBot v11 WebSocket events
  -> per-chat serialized ingestion
  -> SQLite/WAL message state machine
  -> bounded message aggregation and trigger policy
  -> Agent Session and optional conversation lifecycle
  -> OpenAI-compatible model and chat-bound tools
  -> durable outbox
  -> external OneBot v11 HTTP API
```

The same process serves the authenticated management console and SSE updates.
Background managers handle memory consolidation, optional proactive runs, daily
Qzone moments, Qzone interactions and optional identity indexing.

Plugins are the one exception to the single-process model: every enabled plugin
runs in its own child process and talks to the host over newline-delimited JSON
on stdio. The child gets only the capabilities declared in its manifest, and each
capability is implemented host-side (outbound HTTP through `safe-fetch`, storage
inside the plugin's own directory, sends through the normal send queue). This is
what keeps third-party code away from the configuration file and the protocol
client, and it removes the "unhandled exception in a plugin kills the bot" case.

All host-side outbound HTTP (web search, media downloads, plugin HTTP) goes
through `src/llm/safe-fetch.js`. HTTPS GETs and media downloads try HTTP/2
first and fall back to HTTP/1.1 when the server or connection cannot use it;
DNS pinning, private-address blocking, per-hop redirect checks, credential
stripping, body/decompression caps and timeouts apply to both transports. POST
stays on HTTP/1.1 so a request that already reached the peer is never replayed.

## Module Boundaries

| Area | Main modules | Responsibility |
| --- | --- | --- |
| Bootstrap and HTTP | `src/server.js`, `src/console/app.js` | Dependency assembly, lifecycle, event ingestion, console API and SSE |
| Protocol adapter | `src/onebot/onebot.js` | OneBot WebSocket reconnect, HTTP calls and QQ message normalization |
| Durable state | `src/core/store.js` | Message deduplication, leases, outbox, lifecycle transcripts and checkpoints |
| Agent control | `src/core/orchestrator.js` | Trigger policy, concurrency, model/tool loop and recovery |
| Wake eligibility | `src/core/wake-budget.js`, `src/core/wake-input.js` | Budget policy, eligible input, context tier and claim |
| Lease settlement | `src/core/unread-batch.js`, `src/core/wake-settlement.js` | Batch sizing, acknowledgement, failure and post-commit work |
| Mid-run input | `src/llm/midrun-inbox.js`, `src/core/turn-executor.js` | Only messages arriving after the initial claim can interrupt delivery. Stage media, recheck before the request, and claim the matching snapshot only on a fresh response. Cached tool fragments cannot confirm new input. |
| Shutdown | `src/console/app.js`, `src/core/orchestrator.js` | Stop ingress and new wakes synchronously, cancel active runs, then drain workers before closing transport and storage. |
| Incoming batches | `src/core/wake-scheduler.js`, `src/core/waiting-session.js` | Debounce, ownership transfer, preview and session promotion |
| Memory jobs | `src/core/consolidation-jobs.js`, `src/core/memory-consolidation.js` | Admission, cancellation, impression updates and cooldowns |
| Prompt and tools | `src/llm/prompt.js`, `src/tools/` | Persona context and tools restricted to the current chat |
| Persona runtime | `src/personas.js`, `src/llm/bubble-shape.js`, `roles/voice-profiles.json`, `roles/dialogs/` | Card voice profiles, few-shot examples and bubble shaping (code/URL/emoticon-safe) for persona replies only |
| Media reads | `src/core/media-reads.js`, `src/llm/message-visuals.js`, `src/tools/file-reader.js` | Chat-scoped recall cancels pending reads. Uploaded pictures and videos use the current peer's file ID when a link is missing or expired. Visuals use frames, audio is transcribed separately. |
| Delivery guard | `src/core/delivery-guard.js`, `src/llm/midrun-inbox.js` | Recheck leased messages and quoted targets before sending, between bubbles, before retry and around voice synthesis. A same-sender update can interrupt a queued reply within the turn budget. |
| Delivery | `src/onebot/sender.js`, `src/onebot/onebot.js` | Serialize per chat and record each write. Regular private and group sends require a confirmed message ID. An ambiguous result stops the batch for operator review. |
| Outbound network | `src/llm/safe-fetch.js` | HTTP/2-first HTTPS GET/media with HTTP/1.1 fallback, DNS pinning, SSRF checks, per-hop redirects, credential stripping and body/timeout caps |
| Model access | `src/llm/llm.js`, `src/core/providers.js`, `src/core/provider-presets.js` | Chat Completions, retries, provider credentials, usage and per-channel thinking presets |
| Sticker system | `src/onebot/sticker-manager.js`, `src/onebot/stickers.js` | QQ favourites sync, notes, tiered lookup, auto-collect and local asset storage |
| Memory | `src/memory/`, `src/identity/` | Member impressions, handoff state, cross-chat identity index and SQLite FTS5/bigram retrieval with capacity and retention limits |
| Skills | `src/skills/` | Read-only Markdown workflows, manifest validation, per-chat enablement and tool-allowlist narrowing (`skill_list` / `skill_use`) |
| Plugins | `src/plugins/` | Manifest validation (v1/v2), one child process per plugin (NDJSON protocol), host-side capabilities, AES-256-GCM secrets, settings schema, object-bound write approvals, quotas and write audit, index fetching, sha256-anchored install/replace/rollback, revocation |
| MCP resources | `src/mcp/resource-server.js` | Read-only stdio MCP server exposing people memory, memes and pending reminders (sanitised, no config/credentials) |
| Pilots (observability) | `src/pilots/` | Incident panel, relationship shadow evaluation, slang assets, multimodal-context pilot |
| Scheduled social work | `src/features/daily-moments.js`, `src/core/reminders.js`, `src/features/qzone-interactions.js` | Qzone source/draft decisions, recurring reminders (daily/weekly/cron, IANA zones) and their external effects |
| Runtime guards | `src/core/token-saver.js`, `src/core/time-gate.js`, `src/core/redact.js` | Token ceilings, active-hour gating, log redaction |
| Operations | `deploy.sh`, `manage.sh`, `scripts/*.mjs`, `src/ops.js` | Installation, systemd service, health, backup and recovery actions |

`app.js` is the composition root. The protocol, persistence and orchestration
classes are separate, but they run in one process and share the configured data
directory.

## Wake batches and background jobs

A chat has at most one pending batch. Its first arrival bounds the total wait,
and ordinary traffic cannot extend a direct interaction's shorter window.
The latest preview and dispatch use the same probability roll. A timer or a
manual wake takes ownership exactly once. A failed manual precheck leaves the
timer intact. Blocking a chat or pausing removes the preview and timer.
The existing resume policy decides what happens to unread messages.

A waiting session is registered with its batch before any further store reads
or updates. Promotion reuses its live object and ID. Discarding a preview
cannot erase a running or finished session.

Automatic and console consolidation share one per-chat reservation and one
tracked promise. A duplicate console request returns 409, and a stopping
runtime returns 503. Shutdown signals cancellation before waiting for work.
Late results cannot replace impressions or mark unprocessed people. Normal
attempts retain a chat-level cooldown even on failure to bound retries.
Only successful results update individual cooldowns.

## Console configuration changes

The console uses one write queue for form saves, disk reloads and model
replacement edits. The model replacement endpoint accepts one channel at a time.
The general settings form cannot change its cursor or the runtime mode.

| Module | Responsibility |
| --- | --- |
| `src/console/routes/config.js` | Read the request, capture the previous configuration, validate the remote binding, commit, audit and return a sanitized response. |
| `src/console/config/prepare-patch.js` | Prepare the submitted body without modifying the previous configuration. Keep persona timestamps under server control. |
| `src/console/config/form-fields.js` | Resolve section replacements and restore masked fields for JSON editors, search providers and process settings. |
| `src/console/config/provider-keys.js` | Preserve the server-owned ASR, TTS and image provider mappings and bind new values to the selected provider. |
| `src/console/config/runtime.js` | Apply committed changes to active components on both save and reload. |

A change to the active hours reschedules the proactive loop, daily moments,
life feed, Qzone interactions, group digest and admin briefing. Changing the
administrator alone only reschedules the briefing. Storage setters run for
their own fields. When conversation routing changes, compare the effective
mode for each chat using the old and new snapshots. Close affected threads
before the first asynchronous wait so that a chat arriving during a slow
reconnect keeps its new thread.

The write queue covers these console routes. Other configuration writers can
still run during an asynchronous operation. Read the latest generation after
waiting. Only the generation that committed the form can request a compensating
write on startup failure. A failed component refresh does not undo unrelated
committed fields. Reload reports warnings instead of writing back over the
operator's edits.

Import directory constants directly from `src/core/paths.js` for modules that
only need paths. The configuration facades still export the same names for
existing callers. Set `QQ_AGENT_DATA_DIR` before importing modules that use it.

The runtime route tests use a temporary configuration and simulated services.
Run them with the form and dependency tests using
`node --test test/config-runtime-routes.test.mjs test/config-form-fields.test.mjs test/core-paths.test.mjs test/src-imports.test.mjs`.

## Message State Machine

Incoming messages are deduplicated by `(chat_key, platform_message_id)` and use
these durable states:

```text
pending -> leased -> acked
                 \-> pending  (retryable failure)
                 \-> failed   (permanent or exhausted)
                 \-> held     (an external send may have happened)

incoming reply/at/forward
  -> deferred (bounded background enrichment) -> pending
                                              -> acked (silent/catch-up)
                                              -> dropped (blacklist)
```

A unique partial index permits at most one leased run per chat. The Agent only
acknowledges the claimed message IDs after successful processing. Messages that
arrive during a run remain pending for the next batch.

Every outbound effect is inserted into `outbox` before dispatch. A confirmed
response becomes `sent`; a timeout or ambiguous failure becomes `unknown`.
Messages with possible effects are held for operator review instead of being
automatically replayed. This limits duplicate replies but cannot provide the
exactly-once guarantee that the external QQ API does not offer.

### Wake eligibility and settlement

The scheduler and the dispatcher share the daily budget policy. Only an
explicit manual request gets the budget exemption. In direct-only mode the
agent skips blocked senders and checks both the message count and character
limit. If the direct interaction falls outside that batch, the claim starts at
its ID. Earlier ordinary messages remain pending. SQLite verifies the selected
IDs in order inside the claim transaction. A mismatch creates no run and
increments no attempt counters.

Once a lease is acquired, preparation errors follow the same retry rules as
execution errors. Time-window closure archives messages without effects.
The outbox determines whether an uncertain send needs review. A failed or
ambiguous settlement suppresses the fallback message. A completed model run
with a failed acknowledgement is ineligible for automatic model retry when
the failure can be recorded. When the database itself is unavailable, the
existing startup or expiry recovery still owns the durable lease.

Lifecycle mode commits the checkpoint and acknowledgement atomically.
After rollback it can retry the acknowledgement alone. Once input has been
acknowledged, an observer failure cannot turn a successful run into a failed
delivery. The returned status describes the session outcome. Reminders use
the actual sent entries and the outbox to decide delivery.

## Conversation Boundaries

Three identifiers have different ownership:

- `chatKey`: one QQ group or private conversation.
- `sessionId`: one claimed batch and Agent execution, including budgets, tools,
  sends and audit data.
- `threadId`: optional state shared by multiple Sessions in threaded or
  lifecycle mode.

Legacy mode reconstructs bounded context for each triggered batch. Threaded mode
adds deterministic continuation behavior. Lifecycle mode stores an append-only
provider transcript in SQLite while the lifecycle is active, so later Sessions
continue the same model context without keeping an HTTP request open while idle.
Structured checkpoints survive lifecycle rollover.

## Persistence

The deployment data directory contains:

- `config.json`: runtime configuration and credentials, mode `0600`.
- `messages.sqlite`: messages, leases, outbox, threads and checkpoints.
- `sessions/`: per-run audit records.
- `memory/`: member impressions and handoff state.
- Optional feature-specific SQLite databases, such as the identity index.
- Qzone task state and managed sticker metadata.

SQLite uses WAL and `synchronous=FULL` by default; `store.sqliteSynchronous`
can be set to `NORMAL` on IOPS-constrained disks. JSON stores use temporary-file rename
where their modules require atomic replacement. These stores and remote API
effects do not form one global transaction, so each background manager defines
its own idempotency and recovery rules.

## Security Boundaries

- Empty allowlists do not allow traffic unless `allowAllWhenEmpty` is explicit.
- Observe mode archives input but blocks normal model runs and all delivery.
- Tool closures bind sends and reads to the current chat.
- Console credentials are omitted from normal config responses.
- LAN console binding requires a token; plain HTTP still requires a trusted
  network or a TLS reverse proxy.
- Remote image and page retrieval validates schemes, DNS answers, redirects and
  response sizes to reduce SSRF and resource-exhaustion risk.
- Plugin processes run under Node's permission model (read-only access to their
  own directory) and, on Linux, inside a network namespace without interfaces;
  when neither is available the host refuses to load them unless the operator
  explicitly turns isolation off. Plugin packages are only installed from an
  index entry anchored by sha256, and a central revocation list is fetched before
  the plugin hosts start.
- Credentials, login state and runtime data are excluded from Git.

## Linux Deployment

`deploy.sh` is the supported installation and update entry point:

1. Validate Linux, paths, tools, source files and service access.
2. Reuse Node.js 22.19+ with `node:sqlite`, or download a pinned Node archive and
   verify it against the official SHA-256 manifest.
3. Lock the data directory and snapshot the previous application/config/unit.
4. Stop the existing service, synchronize source and run reproducible production
   dependency installation.
5. Create or update configuration without resetting an existing runtime mode.
6. Install and verify a hardened user-level systemd unit.
7. Install the independent GitHub update service/timer, enable linger, start the
   Agent and require `/healthz` to succeed.
8. Restore the prior code, configuration, unit and active state on failure.

The installer records the exact deployed Node executable. `manage.sh` uses that
runtime, so status, backup and recovery commands still work when the host has no
system Node.js installation.

The update timer does not modify the running deployment directly. Its oneshot
worker shallow-fetches GitHub into the data directory, tests a temporary
checkout and then invokes the same `deploy.sh` transaction. Failed updates
disable future automatic attempts and are reported through the running or
restored Agent.

## Testing attachments

Use temporary data and loopback fixtures. The browser test server replaces its own OneBot connection and permits connections only to its local test market. The production client has no test mode.
The first turn and `get_message_images` accept up to four visuals including uploads and quoted messages. Video downloads are limited to 64 MiB. For `read_file` use the message ID in either kind of chat or a listed file ID in a group. This tool keeps its 32 MiB limit.
Run `node --test test/media-*.test.mjs test/e2e-isolation.test.mjs` for cancellation, media and browser isolation checks.

A specific visual follow-up can reuse one acknowledged image or video from the same sender in the same chat for up to 90 seconds. At most one text reply from the bot to that sender may intervene. An explicit quote takes precedence. Ambiguous requests, mixed senders, disabled media, excluded history and withdrawn messages do not qualify. The source stays subject to recall through delivery.

When a download fails, keep its original position separate from the list of successful images. On resumed ACP turns, distinguish earlier images from newly attached blocks. File locator refresh preserves unique identifiers and avoids pairing ambiguous names. Audio uses a separate read and transcription budget.

An accepted recall changes the session key for that chat before its next turn. A late result from the earlier turn cannot restore the old key. Both recall placeholders are distinct from the original message in the incremental history, so a replacement session can resume normally.

### Corroborated numerical details

For one directed or explicit group question, active living memory can promote one already ranked, unexpired fact before the candidate limit. Check the same account, room, name, capture window, authored topic and whole value. A verified quote of a bot answer may supply the value. An explicit lookup can also match a distinctive object named in the question, card and source. Do not use the number alone or assume the current object is identical. Skip ambiguous matches, excluded history and unsafe material. The prompt can include one matching sentence from the active card within the existing limit. Do not append raw history or start additional model calls. Send the supporting message ids through the delivery guard for recall checks.

Run the isolated regression with `node --test test/living-memory-evidence.test.mjs`.

### Late clues and local card retrieval

An explicit single-speaker follow-up may also look for a fact outside the ordinary keyword window. A bounded, per-query sparse index weights rare terms across body text and key facts. A small vocabulary of equivalent terms helps locate candidates. The original authored clause must still support the answer. A thin summary can yield one verified sentence. Delete, expiry, scope checks and recall continue to apply. There is no persisted secondary index, embedding backfill or change to the capture database.

The same verifier handles bursts and newly absorbed messages. Keep the original entries intact. Supplemental lookups stay in the current group, have no remote embedding or recent-card fallback, and can add at most one verified detail to a turn within the remaining character budget. An exact repeat of a directly attached photo may supply a title from a prior caption. For new images a successful, allowed memory query can supply a search term. It cannot assert a fact. Track evidence identifiers through delivery and record the path only after the corresponding input is consumed. Mixed speakers, withdrawn sources and ambiguous evidence cannot enable this path.

### Daily writing route

The daily writing selection belongs to `dailyMoments.writer`. Missing settings keep the existing model and shared writing effort. A configuration update that would change those choices first stores the old effective selection, unless the operator explicitly selects follow mode. A fixed route uses the current transport, keeps credentials out of the selection, and must be confirmed again if its channel changes. Other writing tasks retain their existing resolution. Editing the writer alone does not restart the schedule or enable posting.

Exercise these paths with `node --test test/living-memory-local.test.mjs test/midrun-memory.test.mjs test/daily-writer.test.mjs` and the isolated browser fixture in `test/browser/daily-writer.spec.mjs`.
