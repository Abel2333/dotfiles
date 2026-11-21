import type { releaseUnstartedLease, releaseUnstartedLeases, startJob } from "./jobs";
import type { releasePreparedWorkspaceLease } from "./workspace";

type StartOptions = Parameters<typeof startJob>[0];
type PreparedResources = Partial<Pick<StartOptions, "workspace" | "implementerLeases" | "feasibilityLease">>;
type Startup = {
  startJob: typeof startJob;
  releaseUnstartedLease: typeof releaseUnstartedLease;
  releaseUnstartedLeases: typeof releaseUnstartedLeases;
  releasePreparedWorkspaceLease: typeof releasePreparedWorkspaceLease;
};

/**
 * Coordinate lease ownership for one prepared launch.
 *
 * @param startup Runtime startup and preparation lease operations.
 * @returns A handoff whose start transfers the leases on invocation. Release
 *   before handoff attempts every preparation lease in reverse acquisition order
 *   and returns any errors. Workspace deletion remains the caller's decision.
 */
export function createLaunchHandoff(startup: Startup) {
  let handedOff = false;
  return {
    get handedOff() {
      return handedOff;
    },
    start(options: StartOptions) {
      handedOff = true;
      return startup.startJob(options);
    },
    async releaseIfUnstarted(resources: PreparedResources): Promise<unknown[]> {
      if (handedOff) return [];
      const errors: unknown[] = [];
      for (const release of [
        () => startup.releaseUnstartedLeases(resources.implementerLeases),
        () => startup.releasePreparedWorkspaceLease(resources.workspace),
        () => startup.releaseUnstartedLease(resources.feasibilityLease),
      ]) {
        try { await release(); }
        catch (error) { errors.push(error); }
      }
      return errors;
    },
  };
}
