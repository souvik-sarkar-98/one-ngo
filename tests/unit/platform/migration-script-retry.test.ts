import { describe, expect, it } from 'vitest';
import { retryingScriptTimeouts } from '../../../packages/platform/src/application/migration/migration-service.js';
import { ScriptFailure } from '../../../packages/platform/src/domain/script-failure.js';

const limit = () => new ScriptFailure('script_limit', "Script 'memberDonationStatus': Script exceeded its 250 ms time limit.");

describe('migration check: a script that ran out of time is tried again', () => {
  it('passes a row whose script overran once, as on a busy machine', async () => {
    let calls = 0;
    const out = await retryingScriptTimeouts(async () => {
      if (++calls === 1) throw limit();
      return 'ready';
    });
    expect(out).toBe('ready');
    expect(calls).toBe(2);
  });

  it('still reports a script that overruns every time, after three attempts', async () => {
    let calls = 0;
    await expect(
      retryingScriptTimeouts(async () => {
        calls++;
        throw limit();
      }),
    ).rejects.toMatchObject({ code: 'script_limit', message: expect.stringContaining('memberDonationStatus') });
    expect(calls).toBe(3);
  });

  it('does not repeat other failures', async () => {
    for (const e of [new ScriptFailure('script_failed', 'The member is not active.'), new ScriptFailure('script_limit', 'Script exceeded its memory limit.'), new Error('boom')]) {
      let calls = 0;
      await expect(
        retryingScriptTimeouts(async () => {
          calls++;
          throw e;
        }),
      ).rejects.toBe(e);
      expect(calls).toBe(1);
    }
  });
});
