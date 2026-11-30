// Runs `concurrency` copies of a polling loop. Each loop calls `step` again
// and again; `step` returns true if it did some work (so try again right
// away) or false if there was nothing to do (so wait `idleMs` first).
// Used by both the generation worker and the webhook sender.
export function runLoops(
  step: () => Promise<boolean>,
  opts: { concurrency: number; idleMs?: number; log?: (msg: string, extra?: object) => void; name: string },
) {
  let stopping = false;
  const idleMs = opts.idleMs ?? 500;
  const loop = async () => {
    while (!stopping) {
      try {
        const didWork = await step();
        if (!didWork) await new Promise((r) => setTimeout(r, idleMs));
      } catch (err) {
        // e.g. database restarting: wait and keep going
        opts.log?.(`${opts.name} loop error`, { err: (err as Error).message });
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };
  const loops = Array.from({ length: opts.concurrency }, loop);
  return {
    // Finish the work in hand, then stop. Work cut off by a hard kill is
    // retaken by another worker when its lease runs out.
    async stop() {
      stopping = true;
      await Promise.all(loops);
    },
  };
}
