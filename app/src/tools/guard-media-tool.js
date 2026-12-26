import { withMediaSources } from '../core/media-reads.js';
import { isBlockedSender } from '../core/blocklist.js';

const mediaTools = new Set(['get_message_images', 'get_message_audio', 'read_file', 'read_forward', 'reverse_image_search']);

export function guardMediaTool(def) {
  if (!mediaTools.has(def.name)) return def;
  return {
    ...def,
    async execute(ctx, args) {
      const input = Array.isArray(ctx.session?.trigger) ? ctx.session.trigger : [];
      const direct = (def.name === 'read_file' && String(args?.fileId || '').trim())
        || (def.name === 'reverse_image_search' && String(args?.url || '').trim());
      const mid = direct ? null : args?.messageId;
      const entries = mid == null ? input : [...input, { mid }];
      try {
        const result = await withMediaSources(ctx, entries, signal => def.execute({ ...ctx, signal }, args));
        if (mid != null) {
          const source = ctx.store?.deliverySource?.(ctx.chatKey, mid, true);
          if (source?.eventKind === 'recalled' || (source && !source.self && isBlockedSender(ctx.chatKey, source.senderId))) {
            return unavailable();
          }
          if (!result?.isError) ctx.mediaSources?.add(String(mid));
        }
        return result;
      } catch (error) {
        if (error?.code === 'DELIVERY_CANCELLED') return unavailable();
        throw error;
      }
    }
  };
}

function unavailable() {
  return { content: '原消息已不可见，未读取附件，不要重试或推测内容。', isError: true, reportIncident: false };
}
