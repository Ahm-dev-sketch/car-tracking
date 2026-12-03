import { describe, expect, it } from 'vitest';
import {
  evaluateIncomingInvite,
  findExistingCallChannel,
  getCallChannelName,
} from './call-signaling';

describe('call-signaling (user-scoped)', () => {
  it('derives a deterministic per-user channel name (single subscription topic)', () => {
    expect(getCallChannelName('u1')).toBe('call:user:u1');
    expect(getCallChannelName('u1')).toBe(getCallChannelName('u1'));
    expect(getCallChannelName('u1')).not.toBe(getCallChannelName('u2'));
  });

  it('rings for a fresh incoming invite directed at self, independent of any widget', () => {
    const result = evaluateIncomingInvite(
      { fromUserId: 'caller', toUserId: 'me', fromName: 'Caller' },
      'me',
      'idle',
    );
    expect(result).toEqual({ kind: 'ring', payload: { fromUserId: 'caller', toUserId: 'me', fromName: 'Caller' } });
  });

  it('ignores invites meant for another user', () => {
    expect(evaluateIncomingInvite({ fromUserId: 'a', toUserId: 'someone-else' }, 'me', 'idle').kind).toBe('ignore');
  });

  it('ignores own echo and ICE-restart signals', () => {
    expect(evaluateIncomingInvite({ fromUserId: 'me', toUserId: 'me' }, 'me', 'idle').kind).toBe('ignore');
    expect(evaluateIncomingInvite({ fromUserId: 'a', toUserId: 'me', isIceRestart: true }, 'me', 'idle').kind).toBe('ignore');
  });

  it('reports busy when already in a call', () => {
    expect(evaluateIncomingInvite({ fromUserId: 'a', toUserId: 'me' }, 'me', 'connected').kind).toBe('busy');
  });

  it('finds a pre-existing channel by topic (prevents duplicate listeners)', () => {
    const channels = [{ topic: 'realtime:call:user:u1' }, { topic: 'other' }];
    expect(findExistingCallChannel(channels, 'u1')?.topic).toBe('realtime:call:user:u1');
    expect(findExistingCallChannel(channels, 'u2')).toBeUndefined();
  });
});