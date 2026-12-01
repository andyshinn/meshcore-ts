import type { CommandName, FrameLogEntry, MockRadio } from '@andyshinn/meshcore-mock-radio';

/** The live fault controls of a mock transport (`transport.faults`). */
interface Faults {
  dropNext: number;
  delay: number | string;
}

/** What {@link faultReplyTo} does to the reply. */
export type ReplyFault = { delayMs: number } | { drop: true };

/**
 * Delay or drop the radio's reply to the next `command` the radio receives,
 * and leave every other frame alone.
 *
 * Stopgap for a targeted fault (a frame filter on `faults`), proposed upstream
 * in the integration plan. The mock's `delay` / `dropNext` are connection-wide,
 * so this arms them from the frame log: when the radio logs the command coming
 * in, it sets the fault, and once the radio has logged its reply (the log
 * entry is written just before the frame reaches the transport) it clears the
 * fault again on the next microtask. The radio handles one command at a time,
 * so the first frame it writes after logging the command is that command's
 * reply.
 *
 * A delayed reply still holds back every frame after it: the transport keeps
 * radio-to-client order, as a serial or BLE link does.
 *
 * Returns a function that disarms the fault if it has not fired yet.
 */
export function faultReplyTo(radio: MockRadio, faults: Faults, command: CommandName, fault: ReplyFault): () => void {
  let armed = false;
  const onFrame = (entry: FrameLogEntry): void => {
    if (!armed && entry.dir === 'in' && entry.type === command) {
      armed = true;
      if ('drop' in fault) faults.dropNext = 1;
      else faults.delay = fault.delayMs;
      return;
    }
    if (armed && entry.dir === 'out' && entry.kind === 'response') {
      off();
      queueMicrotask(() => {
        if ('drop' in fault) faults.dropNext = 0;
        else faults.delay = 0;
      });
    }
  };
  const off = radio.frameLog.on('frame', onFrame);
  return off;
}
