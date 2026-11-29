// Автономна версія: мережеві модулі Node (http, net, tls…) у браузері недоступні.
function unavailable(): never {
  throw new Error('Мережеві з’єднання сервера недоступні в автономній версії RODIVA');
}
export const createServer = unavailable;
export const connect = unavailable;
export const createConnection = unavailable;
export const request = unavailable;
export const get = unavailable;
export const hostname = () => 'rodiva-browser';
export const tmpdir = () => '/tmp';
export const platform = () => 'browser';
export const cpus = () => [];
export const EOL = '\n';
export default { createServer, connect, createConnection, request, get, hostname, tmpdir, platform, cpus, EOL };
