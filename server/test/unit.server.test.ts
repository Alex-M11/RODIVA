// Модульні тести сервера без БД: зображення, CSV, iCalendar, CSP, обмеження частоти, маршрутизатор.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonical, sealOf } from '../src/modules/audit/chain.js';
import { cleanImage, ImageError, sniffMime } from '../src/modules/photos/image.js';
import { csvCell } from '../src/modules/reports/reports.routes.js';
import { foldIcsLine } from '../src/modules/calendar/calendar.routes.js';
import { buildCsp } from '../src/http/app.js';
import { RateLimiter } from '../src/http/rate-limit.js';
import { Router, parseCookies, serializeCookie } from '../src/http/core.js';
import { scrub } from '../src/modules/audit/audit.js';
import { encryptPayload, generateVapidKeys, vapidAuthorization } from '../src/modules/channels/webpush.js';
import { buildMessage, plaintextAuthAllowed } from '../src/modules/channels/email.js';
import { unsubscribeToken, verifyUnsubscribeToken } from '../src/modules/channels/delivery.js';
import { notificationButtons } from '../src/modules/channels/telegram.js';
import { decryptPush, uaKeys, verifyVapid } from './fakes-channels.js';
import { parseCsv, parseRegistryCsv } from '../src/modules/protection/registry.service.js';

function png(chunks: Array<[string, Buffer]>): Buffer {
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  for (const [type, data] of chunks) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    parts.push(len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4));
  }
  return Buffer.concat(parts);
}

test('зображення: PNG без текстових метаданих; підробки відхиляються', () => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(640, 0);
  ihdr.writeUInt32BE(480, 4);
  const p = png([['IHDR', ihdr], ['tEXt', Buffer.from('Author\0Secret')], ['IDAT', Buffer.from([1, 2, 3])], ['IEND', Buffer.alloc(0)]]);
  const r = cleanImage(p, 'image/png');
  assert.equal(r.width, 640);
  assert.equal(r.height, 480);
  assert.deepEqual(r.removed, ['tEXt']);
  assert.ok(!r.data.includes(Buffer.from('Secret')));
  assert.equal(sniffMime(Buffer.from('GIF89a')), null);
  assert.throws(() => cleanImage(Buffer.from('<?xml version="1.0"?><svg/>')), ImageError);
  assert.throws(() => cleanImage(p, 'image/jpeg'), /не відповідає/);
  const huge = Buffer.alloc(13);
  huge.writeUInt32BE(20000, 0);
  huge.writeUInt32BE(20000, 4);
  assert.throws(() => cleanImage(png([['IHDR', huge], ['IEND', Buffer.alloc(0)]])), /завелике/);
});

test('CSV: захист від формул, числа не псуються, роздільники екрануються', () => {
  assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(csvCell('+380501234567'), '+380501234567');
  assert.equal(csvCell('-cmd'), "'-cmd");
  assert.equal(csvCell('@x'), "'@x");
  assert.equal(csvCell(-4.5), '-4,5');
  assert.equal(csvCell('+2 %'), '+2 %');
  assert.equal(csvCell('a;b'), '"a;b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell(null), '');
});

test('iCalendar: згортання рядків без розриву UTF-8', () => {
  const long = 'SUMMARY:' + 'Плановий огляд поля №3: шкідники, хвороби, бур’яни '.repeat(3);
  const folded = foldIcsLine(long);
  for (const l of folded.split('\r\n')) assert.ok(Buffer.byteLength(l) <= 75);
  assert.equal(folded.split('\r\n ').join(''), long);
});

test('CSP: хеш importmap; InclusiveWeb додає лише свої джерела', () => {
  const csp = buildCsp(['abc=']);
  assert.match(csp, /script-src 'self' 'sha256-abc='/);
  assert.doesNotMatch(csp, /inclusiveweb/);
  assert.match(csp, /object-src 'none'/);
});

test('обмеження частоти: ковзне вікно', () => {
  const rl = new RateLimiter(3, 1000);
  const t0 = 1_000_000;
  assert.ok(rl.hit('k', t0) && rl.hit('k', t0 + 1) && rl.hit('k', t0 + 2));
  assert.ok(!rl.hit('k', t0 + 3));
  assert.ok(rl.retryAfterSec('k', t0 + 3) >= 1);
  assert.ok(rl.hit('k', t0 + 1001));
  assert.ok(rl.hit('other', t0));
});

test('маршрутизатор, cookie та очищення секретів для аудиту', () => {
  const r = new Router();
  r.get('/api/v1/fields/:id', () => 1);
  r.post('/api/v1/fields', () => 2);
  const m = r.match('GET', '/api/v1/fields/abc');
  assert.ok(m && 'route' in m && m.params.id === 'abc');
  assert.deepEqual(r.match('DELETE', '/api/v1/fields'), { methodNotAllowed: true });
  assert.equal(r.match('GET', '/api/v2/x'), null);
  assert.deepEqual(parseCookies('a=1; rodiva_session=x%20y'), { a: '1', rodiva_session: 'x y' });
  assert.match(serializeCookie('s', 'v', { maxAgeSec: 10, secure: true }), /HttpOnly; Secure; SameSite=Lax/);
  assert.deepEqual(scrub({ password: 'p', nested: { token: 't', ok: 1 }, list: [{ secret: 's' }] }), { password: '[приховано]', nested: { token: '[приховано]', ok: 1 }, list: [{ secret: '[приховано]' }] });
});

test('Web Push: тестовий вектор RFC 8291 (Додаток A) і зворотне розшифрування', () => {
  const body = encryptPayload(
    Buffer.from('When I grow up, I want to be a watermelon'),
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    'BTBZMqHH6r4Tts7J_aSIgg',
    { salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), asPrivate: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url') }
  );
  assert.equal(
    body.toString('base64url'),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
  );
  const ua = uaKeys();
  const text = 'Заморозок −3 °C у четвер — накрийте розсаду';
  assert.equal(decryptPush(encryptPayload(Buffer.from(text), ua.p256dh, ua.auth), ua), text);
  assert.throws(() => encryptPayload(Buffer.from('x'), 'AAAA', ua.auth), /p256dh/);
  const keys = generateVapidKeys();
  const auth = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', keys, 'mailto:a@b.c');
  const v = verifyVapid(auth, 'https://fcm.googleapis.com');
  assert.ok(v.ok, v.error ?? "");
  assert.equal(verifyVapid(auth, 'https://updates.push.services.mozilla.com').ok, false);
});

test('email: заголовки без ін’єкцій, UTF-8 тема; токени відписки підписані', () => {
  const msg = buildMessage({ to: 'a@b.c', subject: 'Нагадування', text: 'Привіт' }, 'RODIVA <no-reply@rodiva.local>');
  assert.match(msg, /^From: RODIVA <no-reply@rodiva\.local>\r\n/);
  assert.match(msg, /Subject: =\?UTF-8\?B\?/);
  assert.throws(() => buildMessage({ to: 'a@b.c', subject: 'x\r\nBcc: evil@x.y', text: '' }), /перенос/);
  const t = unsubscribeToken('11111111-1111-4111-8111-111111111111', 'category:weather');
  assert.deepEqual(verifyUnsubscribeToken(t), { userId: '11111111-1111-4111-8111-111111111111', scope: 'category:weather' });
  const [p, sig] = t.split('.');
  const tampered = Buffer.from(JSON.stringify({ u: '22222222-2222-4222-8222-222222222222', s: 'email' })).toString('base64url');
  assert.equal(verifyUnsubscribeToken(`${tampered}.${sig}`), null);
  assert.equal(verifyUnsubscribeToken(`${p}.`), null);
  assert.equal(verifyUnsubscribeToken('garbage'), null);
});

test('Telegram: кнопки дій компактні, без посилання на не-HTTPS адресу', () => {
  const rows = notificationButtons({ id: '11111111-1111-4111-8111-111111111111', link: '/fields', event_id: null, type: 'reminder' })!;
  const flat = rows.flat();
  assert.ok(flat.every((b) => !b.url), 'localhost без https — без кнопки-посилання');
  assert.ok(flat.every((b) => !b.callback_data || Buffer.byteLength(b.callback_data) <= 64));
  assert.ok(!flat.some((b) => b.callback_data?.startsWith('d:')), '«Виконано» лише для подій календаря');
  assert.equal(notificationButtons({ id: 'x', link: null, event_id: null, type: 'digest' }), undefined);
});

test('CSV реєстру: лапки, роздільники, перенос у лапках; рядки з помилками не зупиняють розбір', () => {
  assert.deepEqual(parseCsv('a;b\n"x;y";"say ""hi"""\r\n"multi\nline";2\n\n'), [['a', 'b'], ['x;y', 'say "hi"'], ['multi\nline', '2']]);
  assert.deepEqual(parseCsv('\uFEFFa,b\n1,2'), [['a', 'b'], ['1', '2']]);
  const csv = 'registration_number;name;product_class;crop_id;crop_text;target;rate_min;rate_max;rate_unit;max_applications\n'
    + 'R1;Препарат;herbicide;maize;Кукурудза;Бур’яни;1,0;1,2;l_ha;1\n'
    + 'R1;Препарат;herbicide;;Сорго;Бур’яни;1,0;1,2;l_ha;1\n'
    + 'R2;;bad;maize;Кукурудза;;x;1;l_ha;0';
  const r = parseRegistryCsv(csv, new Set(['maize']));
  assert.equal(r.products.length, 1);
  assert.equal(r.products[0].uses.length, 2);
  assert.equal(r.products[0].uses[0].rate_min, 1);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].line, 4);
  assert.match(r.errors[0].message, /немає назви.*невідомий клас.*немає об’єкта.*не число/);
  assert.ok(r.warnings.some((w) => w.line === 3 && /не зіставлено/.test(w.message)));
  assert.match(parseRegistryCsv('name;x\n1;2', new Set()).errors[0].message, /Немає обов’язкових колонок/);
});

test('SMTP: пароль без шифрування — лише до сервера на цьому комп’ютері або за явним дозволом', () => {
  assert.equal(plaintextAuthAllowed('127.0.0.1'), true);
  assert.equal(plaintextAuthAllowed('localhost'), true);
  assert.equal(plaintextAuthAllowed('::1'), true);
  assert.equal(plaintextAuthAllowed('smtp.example.org'), false);
  assert.equal(plaintextAuthAllowed('192.168.1.10'), false);
  assert.equal(plaintextAuthAllowed('smtp.example.org', true), true);
});

// ── Ланцюжок печаток журналу аудиту ─────────────────────────────────────────
test('ланцюжок аудиту: стабільний JSON (порядок ключів, дати) і HMAC залежить від кожного поля та попередньої печатки', () => {
  assert.equal(canonical({ b: 1, a: [true, null, 'x'], d: new Date('2026-10-12T10:00:00.000Z') }), '{"a":[true,null,"x"],"b":1,"d":"2026-10-12T10:00:00.000Z"}');
  assert.equal(canonical({ x: undefined, y: 2 }), '{"y":2}');
  const row = { id: 7, at: '2026-10-12T10:00:00Z', actor_id: null, actor_role: 'admin', action: 'settings.update', object_type: 'settings', object_id: null, before_json: { b: 1, a: 2 }, after_json: null, ip: '127.0.0.1', user_agent: 'x', session_ref: 's' };
  const key = Buffer.alloc(32, 1);
  const h = sealOf('genesis', row, key);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(sealOf('genesis', { ...row, before_json: { a: 2, b: 1 }, at: new Date('2026-10-12T10:00:00Z') }, key), h, 'порядок ключів і тип дати не впливають');
  assert.notEqual(sealOf('genesis', { ...row, actor_role: 'student' }, key), h);
  assert.notEqual(sealOf('інша', row, key), h);
  assert.notEqual(sealOf('genesis', row, Buffer.alloc(32, 2)), h, 'без ключа печатку не підробити');
});
