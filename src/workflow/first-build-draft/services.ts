import type { Pool, WorkHandler } from '../kernel/index.ts';
import { legacy } from '../legacy.ts';
import { WORK } from './machine.ts';

export function draftServices({ config, pool }: { config: any; pool: Pool }): Record<string, WorkHandler> {
  const maxAttempts = 3;
  return {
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
