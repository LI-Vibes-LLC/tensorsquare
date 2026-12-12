import { safeErrorText } from './secrets.js';

/**
 * Runs one periodic task (a timer's): a failure (the database busy beyond its timeout while another process holds the
 * write lock, say) is logged, credentials redacted, and the task is tried again at its next turn. Nothing is thrown out of
 * a timer callback, where it would end the process and both listeners with it.
 */
export function guarded(task: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'periodic task failed; tried again next time', task, error: safeErrorText(err) }));
  }
}
