# Offline cross-message evidence checks

Experimental evaluation tools only. No application import points, ranking changes, model, embedding, QQ connection, send queue, production settings, or migrations. Requires the matching application tree with its dependencies, Linux, Node 22 and Python 3. Use an isolated account with no network access and a disposable empty working area. Do not point tests at a live data directory. The sibling offline.cjs also denies Node networking.

## Reproduce the synthetic checks

From recall-lab/context, set APP to an absolute path to a clean application checkout. Use an empty private HOME, TMPDIR and QQ_AGENT_DATA_DIR. Only run trusted synthetic input files. Run both directions with the same files.

```sh
export NODE_OPTIONS="--require=$(realpath ../offline.cjs)"
node --no-warnings source-audit-test.mjs "$APP"
for order in forward reverse; do
  flags=""
  if [ "$order" = reverse ]; then flags=--reverse; fi
  node --no-warnings controls.mjs "$APP" $flags
  node --no-warnings replay.mjs "$APP" regression $flags
  node --no-warnings replay.mjs "$APP" challenge $flags
  python3 -IB bench.py "$APP" $flags
done
```

The regression set mirrors the existing literal control using the original 31 inputs in two scopes. The challenge set is a development set. Do not report these as unseen. Each target is an independently projection-eligible synthetic sentence. A synthetic card is supplied per target. Use the actual receipt, transaction, projector and request and delivery guards. A separate control checks sibling bindings on one card. This evaluates eligibility given a selected card and an ordinary query. No scoring of card retrieval, model answers, transport or ranking. Later changes can cancel a dependent result. Independently valid claims stay usable for a separate result. Do not split a generated response into guessed safe fragments.

## Independent holdout

Have a different author freeze a synthetic JSON array and its SHA-256 before evaluation. Keep input, digest and scoring code separate. The runner requires a matching digest. Run with:

```sh
node --no-warnings replay.mjs "$APP" blind "$FIXTURE" "$SHA"
node --no-warnings replay.mjs "$APP" blind "$FIXTURE" "$SHA" --reverse
```

An item has scope (group or private), family (frame, correction, attribution, scope or other), rows and facts. A row has by (a is owner, b and c are peers, bot is self), text, optional zero-based replyTo and monotonically ordered phase. Phases 0 to 3 mean before binding, before projection, before request and before send. Targets point to owner rows at phase 0. Each fact has at (row index) and ok (final eligibility). Family and ok are for scoring only. Published tools exclude all holdout inputs, row-level decisions and live data. Never train on a scored holdout. The consistency value compares sorted decisions between directions. Whole-case accuracy requires every fact to agree. Count lost positives and rescued negatives separately. Never pool mirrored, repeated or performance trials into the blind denominator.

## Limits

The scope rules are a deliberately fallible, local lexical baseline, not a live feature. Source authority and all existing delivery guards are mandatory. Neighbouring messages can only veto. A same-author query uses bounded pages, up to 512 rows on each side, a 30 minute lookback before the claim, and stops on excess work or timestamp inversion. It can miss distant qualifiers, ambiguous referents, edits or pruned implicit denials. A control explicitly demonstrates re-admission after removing a weak disavowal. Explicit correction and recall tombstones remain independent. Applying the rule to personal preference sentences says nothing about general knowledge or unsupported quantities. Never turn an ambiguous neighbourhood into a durable deletion or proof of ownership.

Each benchmark arm uses 16 fresh processes per direction with prebuilt synthetic databases. Cold is the first timed projection in a process, excluding imports, database setup and capture. Warm is 48 checks per process with 1, 8 or 32 unrelated author messages, stress uses 182. Each sample includes the request and send gates with local callbacks only. Compare P95 against the base arm in both directions, not just average speed. Monitor peak process RSS separately.

## Optional detached audit

Only on a trusted host with authorization, provide stable, consistent SQLite backup copies of messages.sqlite and living-memory.sqlite plus config.json and history-exclusions.json, no other files. Use the minimum necessary policy subset, no credentials. Never use a live database with immutable reads. Directory mode 0700, regular unlinked copies mode 0600 owned by this user, no symlinks or WAL sidecars. Supply inclusive Unix millisecond bounds.

```sh
node --no-warnings source-audit.mjs "$APP" "$DETACHED_SNAPSHOT" "$FROM_MS" "$THROUGH_MS"
```

Delete the temporary copies after use. Only aggregate counters leave the host. The audit replays today's validation over retained data. It cannot recover historical in-memory references, omitted turns or the model's original reasoning. A quantity screen is not a confirmed number. Never auto-fill an unbound card.
