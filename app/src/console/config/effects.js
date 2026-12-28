import { isDeepStrictEqual as equal } from 'node:util';
import { identityPilotEnabled } from '../../core/config.js';
import { identitySourcesChanged, scheduleChanges, threadModesChanged } from './runtime.js';

// Never return a property name supplied by a client, catalog or plugin.
const sections = [
  'api', 'magpie', 'tts', 'asr', 'imageGen', 'groupDigest', 'dailyMoments', 'adminBriefing',
  'server', 'store', 'conversation', 'plugins', 'mcp', 'timeControl', 'proactive',
  'identityPilot', 'slangPilot', 'incidentPilot', 'allow', 'deny', 'blocklist'
];

export function configEffects(before, after) {
  const differs = k => !equal(before[k], after[k]);
  const changedSections = sections.filter(differs);
  const impacts = [];
  const restart = [];
  const changed = !equal(before, after);
  const field = (k, name) => !equal(before[k]?.[name], after[k]?.[name]);
  if (differs('providers') || differs('providerKeys')) {
    if (!changedSections.includes('api')) changedSections.push('api');
  }
  if (differs('providerKeys') || differs('providers') || field('api', 'apiKey')
    || field('magpie', 'apiKey') || !equal(before.api?.fallback?.apiKey, after.api?.fallback?.apiKey)
    || ['asr', 'imageGen', 'tts'].some(s => ['apiKey', 'keys', 'secretId', 'secretKey'].some(k => field(s, k)))) {
    impacts.push('credentials');
  }
  if (changedSections.includes('api') || differs('magpie')) impacts.push('model');
  if (differs('asr') || differs('tts')) impacts.push('speech');
  if (field('dailyMoments', 'writer')) impacts.push('writer');
  if (field('api', 'priceRemoteUrl') || field('api', 'channelPriceFeeds')) impacts.push('prices');
  if (['maxMessagesPerChat', 'sqliteSynchronous', 'sessionPersistMs', 'sessionCompressAfterDays',
    'sessionMaxTotalMb'].some(k => field('store', k))) impacts.push('storage');
  if (threadModesChanged(before, after)) impacts.push('threads');
  const { tasks, proactive } = scheduleChanges(before, after);
  if (tasks.length) impacts.push('schedule');
  if (proactive) impacts.push('proactive');
  for (const name of ['plugins', 'mcp']) if (differs(name)) impacts.push(name);
  if (differs('incidentPilot') || differs('identityPilot') || differs('slangPilot')
    || (identityPilotEnabled(after) && (differs('persona') || identitySourcesChanged(before, after)))) {
    impacts.push('indexes');
  }
  if (field('server', 'host') || field('server', 'port')) restart.push('server');
  if (restart.length) impacts.push('restart');
  if (changed && !changedSections.length) changedSections.push('settings');
  if (changed && !impacts.length) impacts.push('settings');
  return { changed, changedSections, impacts, restart, warnings: ['upstream_unverified'] };
}
