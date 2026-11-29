#!/usr/bin/env node
// Налаштування нативних проєктів RODIVA після `cap add` / `cap sync` (можна запускати скільки завгодно разів):
//  - Android: дозволи (GPS, мікрофон), версія з package.json, підпис релізу з keystore.properties або змінних
//    середовища (RODIVA_KEYSTORE_FILE, RODIVA_KEYSTORE_PASSWORD, RODIVA_KEY_ALIAS, RODIVA_KEY_PASSWORD);
//    довіра сертифікату RODIVA коледжу, встановленому користувачем (робота через сервер у мережі коледжу);
//    без резервного копіювання даних застосунку (allowBackup=false);
//  - iOS: пояснення дозволів українською (місце, мікрофон, камера, фото, локальна мережа), мова, версія.
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mobile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(mobile, 'package.json'));
const plist = require('plist');
const pkg = JSON.parse(await fs.readFile(path.join(mobile, 'package.json'), 'utf8'));

// 0.5.1 → 501; 1.2.3 → 10203 (versionCode / CFBundleVersion мають лише зростати)
const [maj, min, pat] = pkg.version.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
const build = String(maj * 10000 + min * 100 + pat);

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function edit(file, fn) {
  const before = await fs.readFile(file, 'utf8');
  const after = fn(before);
  if (after !== before) {
    await fs.writeFile(file, after);
    console.log(`оновлено ${path.relative(mobile, file)}`);
  }
}

// ── Android ─────────────────────────────────────────────────────────────────
const android = path.join(mobile, 'android');
if (await exists(android)) {
  await edit(path.join(android, 'app/src/main/AndroidManifest.xml'), (s) => {
    const want = [
      '<uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />',
      '<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />',
      '<uses-permission android:name="android.permission.RECORD_AUDIO" />',
      '<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />',
      // RODIVA працює й на пристроях без GPS чи мікрофона — Google Play не має їх відсіювати
      '<uses-feature android:name="android.hardware.location.gps" android:required="false" />',
      '<uses-feature android:name="android.hardware.microphone" android:required="false" />',
      '<uses-feature android:name="android.hardware.camera" android:required="false" />'
    ].filter((line) => !s.includes(line));
    if (!want.length) return s;
    return s.replace(/(\s*)<\/manifest>\s*$/, `\n    ${want.join('\n    ')}\n</manifest>\n`);
  });

  // Сервер RODIVA в мережі коледжу має власний сертифікат (CA з лаунчера). Телефон довіряє йому, коли
  // користувач установив цей сертифікат; застосункам Android для цього потрібен дозвіл «user» у конфігурації мережі.
  const xmlDir = path.join(android, 'app/src/main/res/xml');
  await fs.mkdir(xmlDir, { recursive: true });
  const nsc = `<?xml version="1.0" encoding="utf-8"?>
<!-- RODIVA: довіра системним сертифікатам і сертифікату RODIVA коледжу, встановленому користувачем (scripts/patch-native.mjs) -->
<network-security-config>
    <base-config cleartextTrafficPermitted="false">
        <trust-anchors>
            <certificates src="system" />
            <certificates src="user" />
        </trust-anchors>
    </base-config>
</network-security-config>
`;
  const nscFile = path.join(xmlDir, 'network_security_config.xml');
  if (!(await exists(nscFile)) || (await fs.readFile(nscFile, 'utf8')) !== nsc) {
    await fs.writeFile(nscFile, nsc);
    console.log(`оновлено ${path.relative(mobile, nscFile)}`);
  }
  await edit(path.join(android, 'app/src/main/AndroidManifest.xml'), (s) =>
    s.includes('android:networkSecurityConfig') ? s : s.replace('<application', '<application\n        android:networkSecurityConfig="@xml/network_security_config"')
  );
  // дані застосунку (сесія входу, записи на пристрої) не йдуть у резервні копії Google і adb backup:
  // інакше відновлена копія на чужому телефоні відкривала б акаунт. Свої дані — «Налаштування → Резервна копія»
  await edit(path.join(android, 'app/src/main/AndroidManifest.xml'), (s) => {
    s = s.replace(/android:allowBackup="true"/, 'android:allowBackup="false"');
    return s.includes('android:fullBackupContent') ? s : s.replace('android:allowBackup="false"', 'android:allowBackup="false"\n        android:fullBackupContent="false"');
  });

  await edit(path.join(android, 'app/build.gradle'), (s) => {
    s = s.replace(/versionCode \d+/, `versionCode ${build}`).replace(/versionName "[^"]*"/, `versionName "${pkg.version}"`);
    if (!s.includes('rodivaSigning')) {
      s = s.replace(
        /\n {4}buildTypes \{\n {8}release \{\n/,
        `
    // Підпис релізу: android/keystore.properties (storeFile, storePassword, keyAlias, keyPassword)
    // або змінні середовища RODIVA_KEYSTORE_FILE, RODIVA_KEYSTORE_PASSWORD, RODIVA_KEY_ALIAS, RODIVA_KEY_PASSWORD.
    def rodivaSigning = new Properties()
    def rodivaSigningFile = rootProject.file('keystore.properties')
    if (rodivaSigningFile.exists()) rodivaSigningFile.withInputStream { rodivaSigning.load(it) }
    def rodivaStore = rodivaSigning.getProperty('storeFile') ?: System.getenv('RODIVA_KEYSTORE_FILE')
    signingConfigs {
        if (rodivaStore) {
            release {
                storeFile file(rodivaStore)
                storePassword rodivaSigning.getProperty('storePassword') ?: System.getenv('RODIVA_KEYSTORE_PASSWORD')
                keyAlias rodivaSigning.getProperty('keyAlias') ?: System.getenv('RODIVA_KEY_ALIAS')
                keyPassword rodivaSigning.getProperty('keyPassword') ?: System.getenv('RODIVA_KEY_PASSWORD')
            }
        }
    }
    buildTypes {
        release {
            if (rodivaStore) signingConfig signingConfigs.release
`
      );
    }
    return s;
  });

  await edit(path.join(android, '.gitignore'), (s) => (s.includes('keystore.properties') ? s : `${s.trimEnd()}\n\n# Ключ підпису RODIVA — ніколи не додавайте до репозиторію\nkeystore.properties\n*.jks\n*.keystore\n`));
}

// ── iOS ─────────────────────────────────────────────────────────────────────
const ios = path.join(mobile, 'ios/App');
if (await exists(ios)) {
  const infoFile = path.join(ios, 'App/Info.plist');
  const info = plist.parse(await fs.readFile(infoFile, 'utf8'));
  const set = {
    CFBundleDevelopmentRegion: 'uk',
    CFBundleLocalizations: ['uk'],
    CFBundleDisplayName: 'RODIVA',
    NSLocationWhenInUseUsageDescription: 'RODIVA показує, де ви на мапі («Де я», «Я на полі»), і додає координати до спостережень у полі.',
    NSMicrophoneUsageDescription: 'RODIVA записує голосові нотатки до спостережень, коли ви натискаєте «Записати».',
    NSCameraUsageDescription: 'RODIVA фотографує рослини, шкідників і поля для спостережень та розпізнавання.',
    NSPhotoLibraryUsageDescription: 'RODIVA додає до спостережень фото, які ви оберете.',
    NSPhotoLibraryAddUsageDescription: 'RODIVA зберігає фото й файли, які ви експортуєте, у вашу медіатеку.',
    NSLocalNetworkUsageDescription: 'RODIVA підключається до сервера RODIVA вашого коледжу в локальній мережі (Wi-Fi коледжу).',
    ITSAppUsesNonExemptEncryption: false,
    UIRequiredDeviceCapabilities: ['arm64']
  };
  let changed = false;
  for (const [k, v] of Object.entries(set)) {
    if (JSON.stringify(info[k]) !== JSON.stringify(v)) {
      info[k] = v;
      changed = true;
    }
  }
  if (changed) {
    await fs.writeFile(infoFile, plist.build(info, { indent: '\t' }) + '\n');
    console.log(`оновлено ${path.relative(mobile, infoFile)}`);
  }
  await edit(path.join(ios, 'App.xcodeproj/project.pbxproj'), (s) =>
    s.replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${pkg.version};`).replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${build};`)
  );
}
