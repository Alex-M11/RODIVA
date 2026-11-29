// Точка входу сервера RODIVA: HTTP API + PWA + фонові завдання.
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { closePool } from './db/pool.js';
import { createHandler } from './http/app.js';
import { buildRouter } from './routes.js';
import { registerCoreJobs } from './jobs/index.js';
import { startJobs, stopJobs } from './jobs/runner.js';
import { registerExtensionJobs, registerExtensions } from './extensions.js';
import { prepareForStart } from './boot.js';
import { setupTelegramWebhook, startTelegramPolling, stopTelegramPolling } from './modules/channels/telegram.js';

export function createApp() {
  registerExtensions();
  const router = buildRouter();
  return createServer(createHandler(router));
}

/** Другий вхід за https:// для телефонів у мережі (режим LAN лаунчера) — той самий обробник. */
export function createTlsApp(): ReturnType<typeof createHttpsServer> | null {
  if (!config.tlsPort || !config.tlsCertFile || !config.tlsKeyFile) return null;
  const router = buildRouter();
  return createHttpsServer({ cert: readFileSync(config.tlsCertFile), key: readFileSync(config.tlsKeyFile) }, createHandler(router));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // APP_SECRET шифрує ключі двофакторного входу й підписує посилання: у production без нього не стартуємо
  const knownSecrets = ['dev-only-secret-change-me', 'change-me-to-a-long-random-string']; // значення за замовчуванням і з .env.example
  if (config.env === 'production' && (knownSecrets.includes(config.appSecret) || config.appSecret.length < 32)) {
    console.error(
      'Не задано надійний APP_SECRET (щонайменше 32 випадкові символи). Згенеруйте, наприклад:\n' +
        '  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64url\'))"\n' +
        'і задайте змінну середовища APP_SECRET. Зберігайте її разом із резервними копіями бази.'
    );
    process.exit(1);
  }
  try {
    await prepareForStart();
  } catch (e) {
    console.error('Не вдалося підготувати базу даних:', (e as Error).message);
    process.exit(1);
  }
  const server = createApp();
  server.requestTimeout = 60_000;
  server.headersTimeout = 20_000;
  server.listen(config.port, config.host, () => {
    console.log(`RODIVA працює: ${config.publicUrl || `http://localhost:${config.port}`}  (API /api/v1, середовище ${config.env})`);
  });
  const tls = createTlsApp();
  if (tls) {
    tls.requestTimeout = 60_000;
    tls.headersTimeout = 20_000;
    tls.listen(config.tlsPort, config.tlsHost, () => console.log(`Для телефонів у мережі: ${config.lanUrls.join(', ') || `https://<адреса комп’ютера>:${config.tlsPort}`}`));
  }
  if (config.jobsEnabled) {
    registerCoreJobs();
    registerExtensionJobs();
    startJobs(config.jobIntervalSec);
  }
  if (config.telegramBotToken && config.telegramMode === 'polling') startTelegramPolling();
  if (config.telegramBotToken && config.telegramMode === 'webhook') {
    void setupTelegramWebhook().then((r) => console.log(r.ok ? '[telegram] webhook зареєстровано' : `[telegram] webhook: ${r.error}`));
  }
  const shutdown = (sig: string) => {
    console.log(`Отримано ${sig}, завершуємо роботу…`);
    stopJobs();
    stopTelegramPolling();
    tls?.close();
    server.close(() => {
      void closePool().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
