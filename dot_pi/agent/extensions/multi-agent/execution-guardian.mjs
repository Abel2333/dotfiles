import { sessionMembers, signalSessionMembers } from "./execution.mjs";

/** Retain a session anchor until all ordinary members stop and its result has been sent.
 * canExit gates shell/result completion; onQuiescent exits the guardian. members and
 * signalMembers are kernel boundaries, injectable for deterministic polling tests.
 * watch starts bounded polling; stop also signals immediately and retries while owned.
 * Inaccessible evidence retains the anchor. This monitor never releases job leases.
 */
export function guardExecutionSession(record, { canExit, onQuiescent, members = sessionMembers, signalMembers = signalSessionMembers }) {
  let timer;
  let stopSignal;
  let ended = false;
  const check = () => {
    if (ended) return;
    try {
      if (stopSignal) signalMembers(record, stopSignal);
      if (canExit() && !members(record.session).some(member => member.pid !== record.pid)) {
        ended = true;
        clearInterval(timer);
        onQuiescent();
      }
    } catch {
      // Unknown membership cannot release the identity anchor.
    }
  };
  const watch = () => { if (!ended) timer ??= setInterval(check, 250); };
  return {
    check,
    watch,
    stop(signal) {
      stopSignal = signal === "SIGKILL" || stopSignal === "SIGKILL" ? "SIGKILL" : "SIGTERM";
      watch();
      check();
    },
  };
}
