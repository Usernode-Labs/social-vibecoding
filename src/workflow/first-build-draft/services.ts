import type { Pool, WorkHandler } from '../kernel/index.ts';
import { legacy } from '../legacy.ts';
import { WORK, VERIFY } from './machine.ts';

export function draftServices({ config, pool }: { config: any; pool: Pool }): Record<string, WorkHandler> {
  const maxAttempts = 3;
  return {
    [VERIFY]: {
      newestOnly: true, resumable: true, concurrency: 2, leaseMs: 180000,
      maxAttempts: 2, maxLostAttempts: 2, backoffMs: () => 5000,
      run(ctx) {
        return legacy('framework2-creation/verify-draft').verify(config, pool, ctx.input,
          ctx.steps({ owner: VERIFY + ':' + ctx.key, triesLeft: 2 - ctx.attempt + (ctx.lostAttempts ?? 0) }), ctx.signal);
      },
    },
    [WORK]: {
      newestOnly: true, resumable: true, concurrency: 2, leaseMs: 300000,
      maxAttempts, maxLostAttempts: 3, backoffMs: n => 10000 * 2 ** (n - 1),
      run(ctx) {
        return legacy('framework2-creation/prepare-draft').prepare(config, pool, ctx.input,
          ctx.steps({ owner: WORK + ':' + ctx.key, triesLeft: maxAttempts - ctx.attempt + (ctx.lostAttempts ?? 0) }), ctx.signal);
      },
    },
  };
}
