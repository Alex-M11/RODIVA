// Підпис Windows-файлів RODIVA (RODIVA.exe, інсталятор, переносна версія, деінсталятор) — викликає electron-builder.
// Сертифікат підпису коду видає центр сертифікації (OV або EV) — його купує коледж; без нього файли лишаються
// непідписаними, а Windows SmartScreen попереджає під час запуску.
//
// Способи (перший заданий):
//   RODIVA_SIGN_COMMAND   — власна команда, {file} замінюється шляхом (Azure Trusted Signing, хмарний HSM тощо)
//   RODIVA_SIGN_THUMBPRINT — Windows: сертифікат у сховищі / на USB-токені (signtool /sha1 …)
//   RODIVA_SIGN_PFX + RODIVA_SIGN_PASSWORD — файл .pfx (Windows: signtool; Linux/macOS: osslsigncode)
// RODIVA_SIGN_TIMESTAMP — сервер позначки часу RFC 3161 (типово DigiCert); підпис з позначкою часу лишається
//   чинним і після завершення строку сертифіката. «none» — без позначки (лише для перевірки збірки).
// RODIVA_SIGN_REQUIRED=1 — зупинити збірку, якщо підписати нічим (для релізу).
const { execFileSync, execSync } = require('node:child_process');
const fs = require('node:fs');

const env = process.env;
const TS = env.RODIVA_SIGN_TIMESTAMP || 'http://timestamp.digicert.com';

function run(bin, args) {
  try {
    execFileSync(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const out = `${e.stderr ?? ''}${e.stdout ?? ''}`.trim().split('\n').slice(-3).join(' ');
    throw new Error(`Підпис не вдався (${bin}${e.signal ? `, ${e.signal}` : `, код ${e.status}`}). ` +
      `Перевірте пароль сертифіката й доступ до сервера позначки часу ${TS} (без інтернету підпис з позначкою неможливий). ${out}`);
  }
}

exports.default = async function sign(configuration) {
  const file = configuration.path;
  if (!file || !fs.existsSync(file)) return;
  const name = require('node:path').basename(file);
  if (env.RODIVA_SIGN_COMMAND) {
    execSync(env.RODIVA_SIGN_COMMAND.replaceAll('{file}', JSON.stringify(file)), { stdio: 'inherit' });
  } else if (env.RODIVA_SIGN_THUMBPRINT && process.platform === 'win32') {
    run('signtool', ['sign', '/sha1', env.RODIVA_SIGN_THUMBPRINT, '/fd', 'sha256', ...(TS === 'none' ? [] : ['/tr', TS, '/td', 'sha256']), '/d', 'RODIVA', file]);
  } else if (env.RODIVA_SIGN_PFX) {
    if (!fs.existsSync(env.RODIVA_SIGN_PFX)) throw new Error(`RODIVA_SIGN_PFX: файл не знайдено (${env.RODIVA_SIGN_PFX})`);
    if (process.platform === 'win32') {
      run('signtool', ['sign', '/f', env.RODIVA_SIGN_PFX, '/p', env.RODIVA_SIGN_PASSWORD ?? '', '/fd', 'sha256', ...(TS === 'none' ? [] : ['/tr', TS, '/td', 'sha256']), '/d', 'RODIVA', file]);
    } else {
      const out = `${file}.signed`;
      run('osslsigncode', ['sign', '-pkcs12', env.RODIVA_SIGN_PFX, '-pass', env.RODIVA_SIGN_PASSWORD ?? '', '-h', 'sha256', '-n', 'RODIVA',
        ...(TS === 'none' ? [] : ['-ts', TS]), '-in', file, '-out', out]);
      fs.renameSync(out, file);
    }
  } else {
    if (env.RODIVA_SIGN_REQUIRED === '1') throw new Error(`Не задано сертифікат підпису (RODIVA_SIGN_PFX, RODIVA_SIGN_THUMBPRINT чи RODIVA_SIGN_COMMAND) — ${name} не підписано`);
    console.log(`  • без підпису: ${name} (сертифікат не задано)`);
    return;
  }
  console.log(`  • підписано: ${name}`);
};
