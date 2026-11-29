// Підключення модулів V2 до точок розширення (хуки фактів, канали сповіщень, фонові завдання).
import { config } from './config.js';
import { registerJob, runJobOnce } from './jobs/runner.js';
import { setChannelHook } from './modules/notifications/notify.js';
import { enqueueDeliveries, processDeliveries, setDeliveryKicker } from './modules/channels/delivery.js';
import { registerInventoryFactHooks } from './modules/inventory/fact-hooks.js';
import { resourcesJob } from './modules/inventory/resources.jobs.js';
import { registerProtectionHooks } from './modules/protection/protection.hooks.js';
import { registryJob } from './modules/protection/registry.jobs.js';
import { learningJob } from './modules/learning/learning.jobs.js';
import { satelliteJob } from './modules/satellite/satellite.service.js';

let registered = false;

export function registerExtensions(): void {
  if (registered) return;
  registered = true;
  // Канали сповіщень: після рішення «доставити» — черга зовнішніх каналів (ТЗ §18.2)
  setChannelHook(enqueueDeliveries);
  // Склад і техніка: матеріали та мотогодини у факті операції, сторно при виправленні (ТЗ §10.3)
  registerInventoryFactHooks();
  // Захист рослин: препарат з довідника реєстру, звірка з регламентом (ТЗ §9.1)
  registerProtectionHooks();
}

/** Фонові завдання модулів V2 (реєструються лише там, де працюють фонові завдання). */
export function registerExtensionJobs(): void {
  registerJob({ name: 'deliveries.process', every: 30, run: (db, now) => processDeliveries(db, now) });
  registerJob({ name: 'resources.check', every: 6 * 3600, run: (db, now) => resourcesJob(db, now) });
  registerJob({ name: 'registry.check', every: 24 * 3600, run: (db, now) => registryJob(db, now) });
  registerJob({ name: 'learning.reminders', every: 3 * 3600, run: (db, now) => learningJob(db, now) });
  // Супутник: нові знімки й підказки «потрібен огляд» (ТЗ §5.12); мережеві запити — поза транзакцією
  if (config.satelliteEnabled) registerJob({ name: 'satellite.check', every: 12 * 3600, transactional: false, run: (_db, now) => satelliteJob(null, now) });
  if (config.jobsEnabled) setDeliveryKicker(() => runJobOnce('deliveries.process'));
}
