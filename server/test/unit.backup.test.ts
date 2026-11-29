// Резервні копії (scripts/backup.mjs): зашифрована копія відновлюється лише з правильним паролем; зміна, обрізання,
// зайві дані й шляхи «за межі» виявляються до запису будь-чого; знімок без фото не зачіпає наявні фото.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { ROOT_DIR } from '../src/config.js';

const PW = 'дуже-довгий пароль 2026';

function makeRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'rodiva-backup-'));
  mkdirSync(path.join(root, 'scripts'));
  for (const f of ['backup.mjs', 'backup-lib.mjs']) cpSync(path.join(ROOT_DIR, 'scripts', f), path.join(root, 'scripts', f));
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'rodiva', version: '9.9.9', type: 'module' }));
  const st = path.join(root, 'storage');
  mkdirSync(path.join(st, 'postgres', 'base', '1'), { recursive: true });
  mkdirSync(path.join(st, 'photos', 'ab'), { recursive: true });
  mkdirSync(path.join(st, 'tls'), { recursive: true });
  writeFileSync(path.join(st, 'postgres', 'PG_VERSION'), '16\n');
  writeFileSync(path.join(st, 'postgres', 'base', '1', '1259'), Buffer.alloc(3 * 1024 * 1024 + 17, 7)); // > кадру шифрування
  writeFileSync(path.join(st, 'photos', 'ab', 'photo.jpg'), Buffer.from('JPEGDATA-оригінал'));
  writeFileSync(path.join(st, 'local-launch.json'), JSON.stringify({ appSecret: 'секрет' }));
  writeFileSync(path.join(st, 'tls', 'ca.crt'), 'CERT');
  writeFileSync(path.join(st, 'empty.txt'), '');
  return root;
}

function cli(root: string, args: string[], password = PW) {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'backup.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, RODIVA_BACKUP_PASSWORD: password, NO_COLOR: '1' } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('зашифрована копія: створення, перевірка, відновлення; без пароля вміст не прочитати', () => {
  const root = makeRoot();
  try {
    assert.match(cli(root, ['create'], 'короткий').out, /коротший за 12/);
    const c = cli(root, ['create']);
    assert.equal(c.code, 0, c.out);
    const dir = path.join(root, 'storage', 'backups');
    const file = path.join(dir, readdirSync(dir).find((n) => n.endsWith('.rodiva-backup'))!);
    const raw = readFileSync(file);
    assert.ok(raw.subarray(0, 14).toString() === 'RODIVA-BACKUP\n');
    for (const plain of ['секрет', 'JPEGDATA', 'CERT']) assert.ok(!raw.includes(Buffer.from(plain)), `«${plain}» не видно у файлі`);
    assert.equal(cli(root, ['verify', file]).code, 0);
    const wrong = cli(root, ['verify', file], 'інший пароль 12345');
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /Неправильний пароль/);

    // зміни в даних — відновлення
    writeFileSync(path.join(root, 'storage', 'local-launch.json'), 'зіпсовано');
    rmSync(path.join(root, 'storage', 'photos'), { recursive: true });
    const r = cli(root, ['restore', file]);
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(root, 'storage', 'local-launch.json'), 'utf8'), JSON.stringify({ appSecret: 'секрет' }));
    assert.equal(readFileSync(path.join(root, 'storage', 'photos', 'ab', 'photo.jpg'), 'utf8'), 'JPEGDATA-оригінал');
    assert.equal(statSync(path.join(root, 'storage', 'postgres', 'base', '1', '1259')).size, 3 * 1024 * 1024 + 17);
    assert.equal(readFileSync(path.join(root, 'storage', 'empty.txt'), 'utf8'), '');
    assert.ok(existsSync(file), 'копії лишаються на місці після відновлення');
    assert.ok(readdirSync(root).some((n) => n.startsWith('storage.before-restore-')), 'попередні дані збережено');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('зашифрована копія: зміна байта, обрізання й дописування — виявляються, нічого не записується', () => {
  const root = makeRoot();
  try {
    // нестисливі дані — копія з кількох кадрів шифрування
    writeFileSync(path.join(root, 'storage', 'photos', 'ab', 'random.bin'), randomBytes(2_500_000));
    assert.equal(cli(root, ['create', '--out', path.join(root, 'out.rodiva-backup')]).code, 0);
    const good = readFileSync(path.join(root, 'out.rodiva-backup'));
    const cases: Array<[string, Buffer, RegExp]> = [
      ['змінено байт', Buffer.from(good.map((b, i) => (i === good.length - 1000 ? b ^ 1 : b))), /пошкоджено або змінено/],
      ['обрізано', good.subarray(0, good.length - 200), /обрізано|пошкоджено/],
      ['дописано', Buffer.concat([good, Buffer.from('xyz')]), /зайві дані|пошкоджено/i],
      ['змінено заголовок', Buffer.from(good.toString('latin1').replace('"app_version":"9.9.9"', '"app_version":"9.9.8"'), 'latin1'), /Неправильний пароль або файл копії пошкоджено/]
    ];
    for (const [name, data, re] of cases) {
      const f = path.join(root, `${name}.rodiva-backup`);
      writeFileSync(f, data);
      const r = cli(root, ['restore', f]);
      assert.equal(r.code, 1, `${name}: ${r.out}`);
      assert.match(r.out, re, name);
      assert.match(r.out, /Нічого не змінено/, name);
      assert.ok(!existsSync(path.join(root, 'storage.restore-tmp')), `${name}: тимчасові файли прибрано`);
    }
    assert.ok(!readdirSync(root).some((n) => n.startsWith('storage.before-restore-')), 'поточні дані не чіпали');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('знімок без фото (як робить лаунчер): відновлює базу й налаштування, наявні фото лишаються; шляхи «за межі» відхиляються', async () => {
  const root = makeRoot();
  try {
    const lib = await import(pathToFileURL(path.join(root, 'scripts', 'backup-lib.mjs')).href);
    const P = lib.rodivaPaths(root);
    mkdirSync(P.BACKUPS, { recursive: true });
    const snap = path.join(P.BACKUPS, 'RODIVA-test.rodiva-snapshot');
    await lib.writeBackup({ out: snap, entries: lib.collect(P, { withoutMedia: true }), meta: { without_media: true, created_at: new Date().toISOString() }, password: null });
    writeFileSync(path.join(root, 'storage', 'photos', 'ab', 'new.jpg'), 'нове фото після знімка');
    writeFileSync(path.join(root, 'storage', 'postgres', 'PG_VERSION'), 'зіпсовано');
    const r = cli(root, ['restore', snap]);
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(root, 'storage', 'postgres', 'PG_VERSION'), 'utf8'), '16\n');
    assert.equal(readFileSync(path.join(root, 'storage', 'photos', 'ab', 'new.jpg'), 'utf8'), 'нове фото після знімка');

    // підроблений архів зі шляхом ../ — відхиляється
    const zlib = await import('node:zlib');
    const hdr = (type: number, rel: string, size: number) => {
      const p = Buffer.from(rel);
      const h = Buffer.alloc(3 + p.length + 12);
      h.writeUInt8(type, 0);
      h.writeUInt16BE(p.length, 1);
      p.copy(h, 3);
      h.writeUInt32BE(0o644, 3 + p.length);
      h.writeBigUInt64BE(BigInt(size), 3 + p.length + 4);
      return h;
    };
    const meta = Buffer.from('{}');
    const evil = zlib.gzipSync(Buffer.concat([hdr(3, 'meta.json', meta.length), meta, hdr(1, 'storage/../../evil.txt', 4), Buffer.from('EVIL'), hdr(0, '', 0)]));
    const ef = path.join(root, 'evil.rodiva-snapshot');
    writeFileSync(ef, evil);
    const e = cli(root, ['restore', ef]);
    assert.equal(e.code, 1);
    assert.match(e.out, /Недопустимий шлях/);
    assert.ok(!existsSync(path.join(path.dirname(root), 'evil.txt')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('відновлення й копія відмовляються, поки база працює', () => {
  const root = makeRoot();
  try {
    writeFileSync(path.join(root, 'storage', 'postgres', 'postmaster.pid'), `${process.pid}\n`);
    const r = cli(root, ['create']);
    assert.equal(r.code, 1);
    assert.match(r.out, /RODIVA зараз працює/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
