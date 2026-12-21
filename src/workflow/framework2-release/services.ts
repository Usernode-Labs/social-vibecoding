// framework2-release's I/O: a release, production's or a preview's, run by
// src/framework2-platform/release.js. Durable work, reported back as an event. Each
// step is recorded where it lands (the release row, the app database's own
// records, the pointer) or kept in the item's checkpoint, so a retry, or a
// process that takes the item over, carries on from where it stopped.

import type { Json, Pool, WorkHandler } from '../kernel/index.ts';
import { legacy } from '../legacy.ts';
import { WORK } from './machine.ts';

interface Deps { config: any; pool: Pool }
// Tests shorten the wait between tries.
interface Options { retryMs?: number }

const MIN = 60 * 1000;

export function framework2ReleaseServices({ config, pool }: Deps, opts: Options = {}): Record<string, WorkHandler> {
  const backoffMs = (attempt: number) => (opts.retryMs ?? MIN) * 2 ** (attempt - 1);
  return {
    // A production release (release.js releaseProduction). A refusal is its
    // answer; anything else is tried again, resuming: the release once
    // recorded is not made again, and the schema step starts from what the
    // database's records say.
    [WORK.release]: {
      maxAttempts: 4,
      backoffMs,
      leaseMs: 300000,
      concurrency: 4,
      resumable: true,
      newestOnly: true,
      async run(ctx): Promise<Json> {
        const steps = ctx.steps({ owner: `${WORK.release}:${ctx.key}` });
        const appId = Number(ctx.input.appId);
        const released = await legacy('framework2-platform/release').releaseProduction(config, pool,
          { appId, source: ctx.input.source === 'current' ? 'current' : 'main' },
          { signal: ctx.signal, steps });
        // A rename serves the same commit, whose pictures are applied already.
        if (!released.failed && ctx.input.source !== 'current') {
          await legacy('services/first-version-pictures').applyReleasePictures(config, pool, { appId, sha: released.sha });
        }
        return released;
      },
    },
    // A preview attempt's release on a copy of production's database
    // (release.js releasePreview), answered as a prepare's result.
    [WORK.preview]: {
      maxAttempts: 3,
      backoffMs,
      leaseMs: 300000,
      concurrency: 4,
      resumable: true,
      newestOnly: true,
      async run(ctx): Promise<Json> {
        const steps = ctx.steps({ owner: `${WORK.preview}:${ctx.key}` });
        const i = ctx.input;
        return legacy('framework2-platform/release').releasePreview(config, pool,
          { sessionId: Number(i.sessionId), appId: Number(i.appId), n: Number(i.n), head: String(i.head), db: String(i.db) },
          { signal: ctx.signal, steps });
      },
    },
  };
}
