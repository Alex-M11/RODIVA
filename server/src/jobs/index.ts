// Перелік фонових завдань.
import { config } from '../config.js';
import { registerJob } from './runner.js';
import { dispatchDue, sendDigests } from '../modules/notifications/notify.js';
import { frostJob, gddJob } from '../modules/weather/weather.jobs.js';
import { sealPending } from '../modules/audit/chain.js';

export function registerCoreJobs(): void {
  registerJob({ name: 'notifications.dispatch', every: 60, run: (db, now) => dispatchDue(db, now) });
  registerJob({ name: 'notifications.digest', every: 300, run: (db, now) => sendDigests(db, now) });
  // печатки журналу аудиту ставляться й одразу після запитів; завдання — підстраховка (перезапуск, збій)
  registerJob({ name: 'audit.seal', every: 300, transactional: false, run: () => sealPending({ full: true }) });
  if (config.weatherEnabled) {
    registerJob({ name: 'weather.frost', every: 3 * 3600, run: (db, now) => frostJob(db, now) });
    registerJob({ name: 'weather.gdd', every: 6 * 3600, run: (db, now) => gddJob(db, now) });
  }
}
