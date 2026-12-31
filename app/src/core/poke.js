// 拍一拍是协议事件。不能从昵称、提示文案或缺省空值猜测当前账号。
export function pokeId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
  if (typeof value !== 'string') return '';
  const id = value.trim();
  return /^[1-9]\d{0,19}$/.test(id) ? id : '';
}

export function pokeDirection(entry, selfId) {
  if (entry?.eventKind !== 'poke') return 'unknown';
  const bot = pokeId(selfId);
  const from = pokeId(entry.senderId);
  if (entry.self || (from && from === bot)) return 'outgoing';
  const to = pokeId(entry.targetUserId);
  if (!to || !bot || (!from && entry.senderId != null)) return 'unknown';
  // 旧的档位预览只有目标字段。真实入站一定要先校验操作者。
  if (to === bot) return 'bot';
  if (!from) return 'unknown';
  return from === to ? 'self' : 'other';
}

export function isAmbientPoke(entry, selfId) {
  return entry?.eventKind === 'poke' && pokeDirection(entry, selfId) !== 'bot';
}

// 只投影给模型，不改动存储。行首已经有发起人的显示名。避免被两处“你/自己”绕反。
export function pokeText(entry, selfId) {
  switch (pokeDirection(entry, selfId)) {
    case 'bot': return '[拍一拍] 这位发起人戳了你（机器人）';
    case 'self': return '[拍一拍] 这位发起人戳了自己本人，与你无关';
    case 'other': return '[拍一拍] 这位发起人戳了另一位成员，与你无关';
    case 'outgoing': {
      const target = pokeId(entry.targetUserId);
      if (target && entry.chatKey === 'private:' + target) return '[拍一拍] 你（机器人）戳了这位聊天对象';
      if (target && target === pokeId(selfId)) return '[拍一拍] 你（机器人）戳了自己';
      return '[拍一拍] 你（机器人）发出的动作，不是收到的戳一戳';
    }
    default: return '[拍一拍] 目标未确认，不要认作戳你';
  }
}
