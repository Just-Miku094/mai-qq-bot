'use strict';

function collectHumanizeDraft({ patch, c, val, chk, numKeep, intKeepPositive, isClock }) {
  const savedMinMs = Number(c.humanize?.replyDelay?.minMs);
  const savedMaxMs = Number(c.humanize?.replyDelay?.maxMs);
  const fallbackMinMs = Number.isFinite(savedMinMs) ? savedMinMs : 500;
  const fallbackMaxMs = Number.isFinite(savedMaxMs) ? savedMaxMs : 1800;
  const delayMin = numKeep(
    val('#cfg-humanize-delay-min', fallbackMinMs / 1000),
    fallbackMinMs / 1000, 0, 30, 0.5
  );
  const delayMax = numKeep(
    val('#cfg-humanize-delay-max', fallbackMaxMs / 1000),
    fallbackMaxMs / 1000, 0, 30, 1.8
  );
  patch.humanize = {
    ...(c.humanize || {}),
    enabled: chk('#cfg-humanize-enabled', c.humanize?.enabled === true),
    preset: String(val('#cfg-humanize-preset', c.humanize?.preset || 'natural')).trim() || 'natural',
    respectPersonaCard: chk('#cfg-humanize-respect-card', c.humanize?.respectPersonaCard !== false),
    replyDelay: {
      ...(c.humanize?.replyDelay || {}),
      enabled: chk('#cfg-humanize-delay-enabled', c.humanize?.replyDelay?.enabled !== false),
      minMs: Math.round(Math.min(delayMin, delayMax) * 1000),
      maxMs: Math.round(Math.max(delayMin, delayMax) * 1000),
      perCharMs: Math.round(numKeep(
        val('#cfg-humanize-delay-perchar', c.humanize?.replyDelay?.perCharMs ?? 12),
        c.humanize?.replyDelay?.perCharMs, 0, 200, 12
      )),
      capMs: Math.round(numKeep(
        val('#cfg-humanize-cap', (c.humanize?.replyDelay?.capMs > 0 ? c.humanize.replyDelay.capMs : 8000) / 1000),
        (c.humanize?.replyDelay?.capMs > 0 ? c.humanize.replyDelay.capMs : 8000) / 1000, 1, 60, 8
      ) * 1000)
    },
    antiAi: {
      ...(c.humanize?.antiAi || {}),
      enabled: chk('#cfg-humanize-antaienabled', c.humanize?.antiAi?.enabled !== false),
      blockSevere: chk('#cfg-humanize-blocksevere', c.humanize?.antiAi?.blockSevere !== false)
    },
    personaState: {
      ...(c.humanize?.personaState || {}),
      enabled: chk('#cfg-humanize-state-enabled', c.humanize?.personaState?.enabled !== false),
      sleepStart: (() => {
        const raw = String(val('#cfg-humanize-sleep-start', c.humanize?.personaState?.sleepStart || '00:00')).trim();
        return isClock(raw) ? raw : (c.humanize?.personaState?.sleepStart || '00:00');
      })(),
      sleepEnd: (() => {
        const raw = String(val('#cfg-humanize-sleep-end', c.humanize?.personaState?.sleepEnd || '07:00')).trim();
        return isClock(raw) ? raw : (c.humanize?.personaState?.sleepEnd || '07:00');
      })()
    },
    shape: {
      ...(c.humanize?.shape || {}),
      maxBubbles: intKeepPositive(val('#cfg-humanize-max-bubbles', c.humanize?.shape?.maxBubbles ?? 3), c.humanize?.shape?.maxBubbles, 1, 8, 3)
    },
    actions: {
      ...(c.humanize?.actions || {}),
      maxPerRun: intKeepPositive(val('#cfg-humanize-actions-max', c.humanize?.actions?.maxPerRun ?? 4), c.humanize?.actions?.maxPerRun, 1, 20, 4),
      stickerCooldownMs: Math.round(numKeep(
        val('#cfg-humanize-cooldown-sticker', (c.humanize?.actions?.stickerCooldownMs ?? 60000) / 1000),
        (c.humanize?.actions?.stickerCooldownMs ?? 60000) / 1000, 0, 3600, 60
      ) * 1000),
      pokeCooldownMs: Math.round(numKeep(
        val('#cfg-humanize-cooldown-poke', (c.humanize?.actions?.pokeCooldownMs ?? 300000) / 1000),
        (c.humanize?.actions?.pokeCooldownMs ?? 300000) / 1000, 0, 3600, 300
      ) * 1000),
      voiceCooldownMs: Math.round(numKeep(
        val('#cfg-humanize-cooldown-voice', (c.humanize?.actions?.voiceCooldownMs ?? 600000) / 1000),
        (c.humanize?.actions?.voiceCooldownMs ?? 600000) / 1000, 0, 3600, 600
      ) * 1000),
      reactCooldownMs: Math.round(numKeep(
        val('#cfg-humanize-cooldown-react', (c.humanize?.actions?.reactCooldownMs ?? 30000) / 1000),
        (c.humanize?.actions?.reactCooldownMs ?? 30000) / 1000, 0, 3600, 30
      ) * 1000)
    },
    relationship: {
      ...(c.humanize?.relationship || {}),
      enabled: chk('#cfg-humanize-relationship-enabled', c.humanize?.relationship?.enabled !== false)
    },
    memeUse: {
      ...(c.humanize?.memeUse || {}),
      level: (() => {
        const level = String(val('#cfg-humanize-meme-level', c.humanize?.memeUse?.level || 'normal')).trim().toLowerCase();
        return ['off', 'light', 'normal', 'heavy'].includes(level) ? level : 'normal';
      })()
    }
  };
}

export { collectHumanizeDraft };
