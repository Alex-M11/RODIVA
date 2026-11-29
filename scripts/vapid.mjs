#!/usr/bin/env node
// Генерація пари VAPID-ключів для Web Push (RFC 8292). Скопіюйте рядки у .env і перезапустіть сервер.
// Важливо: після зміни ключів старі підписки браузерів перестануть працювати — користувачам
// потрібно буде знову ввімкнути push у налаштуваннях.
import { createECDH, randomBytes } from 'node:crypto';

const ecdh = createECDH('prime256v1');
ecdh.generateKeys();
const pub = ecdh.getPublicKey().toString('base64url');
const priv = ecdh.getPrivateKey().toString('base64url');
console.log('# Web Push (VAPID) — додайте у .env');
console.log(`VAPID_PUBLIC_KEY=${pub}`);
console.log(`VAPID_PRIVATE_KEY=${priv}`);
console.log('VAPID_SUBJECT=mailto:admin@college.example.org');
if (process.argv.includes('--with-secret')) {
  console.log('\n# Секрет для підписів (відписка з листів тощо)');
  console.log(`APP_SECRET=${randomBytes(32).toString('base64url')}`);
}
