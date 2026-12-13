import { describe, expect, it } from 'vitest';
import { shouldRunCheck } from './validate-change.ts';

describe('validate-change hook', () => {
  it('skips the check when the session did not edit files', () => {
    expect(shouldRunCheck({ session_id: 'session-1' }, false)).toBe(false);
  });

  it('runs the check when the session edited files', () => {
    expect(shouldRunCheck({ session_id: 'session-1' }, true)).toBe(true);
  });

  it('skips the check when the stop hook is already active', () => {
    expect(
      shouldRunCheck({ session_id: 'session-1', stop_hook_active: true }, true),
    ).toBe(false);
  });

  it('skips the check when an Antigravity stop continuation is already active', () => {
    expect(
      shouldRunCheck(
        { conversationId: 'conv-1', continuationActive: true },
        true,
      ),
    ).toBe(false);
  });

  it('skips the check when Antigravity still has background tasks running', () => {
    expect(
      shouldRunCheck({ conversationId: 'conv-1', fullyIdle: false }, true),
    ).toBe(false);
  });

  it.each(['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS'])(
    'skips the check when Antigravity stops with terminationReason %s',
    (terminationReason) => {
      expect(
        shouldRunCheck(
          { conversationId: 'conv-1', terminationReason, fullyIdle: true },
          true,
        ),
      ).toBe(false);
    },
  );

  it('runs the check when Antigravity finishes normally after edits', () => {
    expect(
      shouldRunCheck(
        {
          conversationId: 'conv-1',
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
          continuationActive: false,
        },
        true,
      ),
    ).toBe(true);
  });

  it('runs the check when the hook input has no session id', () => {
    expect(shouldRunCheck({}, false)).toBe(true);
  });
});
