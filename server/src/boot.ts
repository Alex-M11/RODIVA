// Підготовка під час старту сервера (хостинг «з коробки», ТЗ §29): міграції, демо-дані для порожньої бази,
// ключі Web Push. Вмикається змінними AUTO_MIGRATE=true, AUTO_SEED=demo (див. render.yaml, docs/DEPLOY.md).
import { config } from './config.js';
import { one, query } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { generateVapidKeys } from './modules/channels/webpush.js';
import { ensureReferenceData } from './db/reference.js';
import { setupNeeded, setupToken, tokenRequired } from './modules/setup/setup.routes.js';
import { getPool } from './db/pool.js';
import { sealPending } from './modules/audit/chain.js';

async function setting(key: string): Promise<string | null> {
  return (await one<{ value: string }>('SELECT value FROM app_settings WHERE key = $1', [key]))?.value ?? null;
}

/** Ключі VAPID: зі змінних середовища або згенеровані один раз і збережені в базі (переживають перезапуски). */
export async function ensureVapidKeys(): Promise<void> {
  if (config.vapidPublicKey && config.vapidPrivateKey) return;
  let pub = await setting('vapid.public');
  let priv = await setting('vapid.private');
  if (!pub || !priv) {
    const k = generateVapidKeys();
    await query(`INSERT INTO app_settings (key, value) VALUES ('vapid.public', $1), ('vapid.private', $2) ON CONFLICT (key) DO NOTHING`, [k.publicKey, k.privateKey]);
    pub = await setting('vapid.public');
    priv = await setting('vapid.private');
  }
  if (pub && priv) {
    config.vapidPublicKey = pub;
    config.vapidPrivateKey = priv;
  }
}

export async function prepareForStart(): Promise<void> {
  if (config.autoMigrate) {
    const applied = await migrate({ quiet: true });
    console.log(applied.length ? `Міграції застосовано: ${applied.join(', ')}` : 'Схема бази актуальна');
  }
  if (config.autoSeed) {
    const n = await one<{ n: number }>('SELECT count(*)::int AS n FROM users').catch(() => null);
    if (n && n.n === 0) {
      const { seed } = await import('./db/seed.js');
      const r = await seed({ quiet: true });
      // робочий режим (хостинг): у демо-адміністратора унікальний пароль (seed) — його видно лише в журналі сервера
      console.log(`Порожня база: додано демо-дані (пароль демо-користувачів Pole-2026-demo; адміністратор admin@rodiva.local — пароль ${r.adminPassword}, при першому вході задайте власний)`);
    }
  }
  // довідники (культури з джерелами, визначник) потрібні будь-якій установці — і новій, і оновленій;
  // ідемпотентно: додає нове й оновлює лише незмінені стартові значення
  await ensureReferenceData(getPool()).catch((e) => console.warn('Довідники не оновлено:', (e as Error).message));
  if (config.env === 'production' && (await setting('demo.seeded').catch(() => null)) === 'true') {
    console.warn(
      '\nУВАГА: у базі демо-дані — навчальні акаунти з опублікованим паролем Pole-2026-demo (адміністратор — з унікальним).\n' +
        'Для справжньої роботи почніть з порожньої бази без AUTO_SEED або змініть паролі всіх демо-акаунтів.\n'
    );
  }
  // вміст видалених фото й нотаток, який не вдалося прибрати раніше (видалення повторюване)
  await import('./modules/photos/store.js').then((m) => m.purgeDeletedMedia()).catch((e) => console.warn('Видалені медіа не прибрано:', (e as Error).message));
  // записи аудиту, зроблені до зупинки сервера, але ще не запечатані
  await sealPending({ full: true }).catch((e) => console.warn('Журнал аудиту не запечатано:', (e as Error).message));
  // лаунчер сам показує адресу й код (і відкриває браузер), тут — для запуску без лаунчера
  if (process.env.RODIVA_LAUNCHER !== '1' && (await setupNeeded().catch(() => false)) && tokenRequired()) {
    const url = `${(config.publicUrl || `http://localhost:${config.port}`).replace(/\/$/, '')}/setup`;
    console.log(`\nПерше налаштування RODIVA: відкрийте ${url} і введіть код ${setupToken()}\n`);
  }
  try {
    await ensureVapidKeys();
  } catch (e) {
    console.warn('Ключі Web Push не підготовлено — push-сповіщення вимкнені:', (e as Error).message);
  }
}
