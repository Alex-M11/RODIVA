# Підпис програми для Windows

Непідписані `RODIVA-…-Windows-Setup-x64.exe`, `…-Portable.exe` і вкладений `RODIVA.exe` Windows запускає з
попередженням SmartScreen («Невідомий видавець»). Справжній підпис неможливо зробити без сертифіката підпису
коду, виданого на коледж (організацію). Його отримує коледж. Збірка вже вміє підписувати всі файли, щойно
сертифікат задано.

## 1. Отримати сертифікат

| Варіант | Що це | Зауваги |
|---|---|---|
| **Azure Trusted Signing** | хмарний підпис Microsoft за підпискою | найпростіше для організацій, не потрібен USB-токен; перевірка організації в Microsoft |
| **OV-сертифікат** (Sectigo, DigiCert, Certum, GlobalSign…) | сертифікат організації | з 2023 року ключ видають лише на апаратному токені або в хмарному HSM, а не файлом .pfx |
| **EV-сертифікат** | розширена перевірка | репутація SmartScreen з’являється швидше |

Для заявки потрібні реєстраційні дані коледжу (ЄДРПОУ, адреса, телефон) і підтвердження від уповноваженої особи.

## 2. Зібрати підписані файли

Сценарій `apps/desktop/build/sign.cjs` викликається для кожного EXE: `RODIVA.exe`, інсталятор, переносна версія,
деінсталятор. Спосіб підпису обирається змінними середовища:

```bash
# USB-токен або сертифікат у сховищі Windows (на Windows; потрібен signtool із Windows SDK)
set RODIVA_SIGN_THUMBPRINT=<відбиток SHA-1 сертифіката>

# хмарний підпис (Azure Trusted Signing, хмарний HSM): власна команда, {file} — шлях до файла
set RODIVA_SIGN_COMMAND=signtool sign /v /fd sha256 /tr http://timestamp.acs.microsoft.com /td sha256 /dlib "…\Azure.CodeSigning.Dlib.dll" /dmdf metadata.json {file}

# файл .pfx (якщо постачальник його видав): Windows — signtool, Linux/macOS — osslsigncode
export RODIVA_SIGN_PFX=/шлях/rodiva.pfx RODIVA_SIGN_PASSWORD=…

# для релізу: зупинити збірку, якщо сертифіката немає
export RODIVA_SIGN_REQUIRED=1
cd apps/desktop && npx electron-builder --win nsis portable --x64 --publish never
```

Підпис отримує позначку часу RFC 3161 (`RODIVA_SIGN_TIMESTAMP`, типово DigiCert), тож лишається чинним і після
завершення строку сертифіката. Для позначки часу потрібен інтернет.

## 3. Перевірити

- Windows: правою кнопкою на EXE → «Властивості» → «Цифрові підписи». Або в PowerShell:
  `Get-AuthenticodeSignature .\RODIVA-0.5.1-Windows-Setup-x64.exe` — має бути `Valid`.
- Linux: `osslsigncode verify -in RODIVA-0.5.1-Windows-Setup-x64.exe`.
- Перевірте й вкладений `RODIVA.exe` після встановлення (`%LOCALAPPDATA%\Programs\RODIVA\RODIVA.exe`).

## Що перевірено під час розробки

Збірку підписано тестовим самопідписаним сертифікатом. Його лише для перевірки створено в середовищі
розробки й до пакета не включено. `osslsigncode verify` підтвердив SHA-256 підпис на всіх чотирьох файлах,
серед них `RODIVA.exe` усередині інсталятора й деінсталятор. Запобіжники Electron після підпису не змінилися.
Підпис із позначкою часу в середовищі розробки не перевірено: там немає доступу до сервера позначки часу.
