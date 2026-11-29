// RODIVA для комп’ютера: сторінці RODIVA (вбудованій або сервера коледжу) доступні лише три дії — дізнатися,
// з яким сервером працює програма, підключитися до сервера й повернутися до даних на цьому комп’ютері.
// Перевірку, хто питає, робить головний процес (apps/desktop/src/main.ts, trustedOrigin).
import { contextBridge, ipcRenderer } from 'electron';

const serverUrl = ipcRenderer.sendSync('rodiva:server-url') as string | null;
const trusted = location.protocol === 'rodiva:' || (serverUrl !== null && location.origin === serverUrl);

if (trusted) {
  contextBridge.exposeInMainWorld('__RODIVA_NATIVE__', {
    platform: 'desktop',
    serverUrl,
    connect: (url: string) => ipcRenderer.invoke('rodiva:connect', url),
    disconnect: () => ipcRenderer.invoke('rodiva:disconnect')
  });
}
