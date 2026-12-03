import { supabase, isSupabaseConfigured } from '@/lib/supabase';

/**
 * Broadcasts a Supabase Realtime event explicitly over REST (`httpSend`)
 * without subscribing over WebSocket, then removes the transient channel
 * from the singleton client.
 */
export async function broadcastRealtimeEvent(
  channelName: string,
  event: string,
  payload: unknown
): Promise<void> {
  if (!isSupabaseConfigured || payload === undefined || payload === null) {
    return;
  }

  const channel = supabase.channel(channelName);
  try {
    await channel.httpSend(event, payload);
  } catch {
    // Best-effort broadcast; DB persistence is source of truth
  } finally {
    if (typeof supabase.removeChannel === 'function') {
      await supabase.removeChannel(channel).catch(() => {});
    }
  }
}
