// Автономна версія: node:url для браузера.
export function fileURLToPath(u: string | URL): string {
  const s = typeof u === 'string' ? u : u.href;
  if (!s.startsWith('file://')) throw new TypeError('Очікується file: URL');
  return decodeURIComponent(s.slice('file://'.length).replace(/^\/\/[^/]*/, ''));
}

export function pathToFileURL(p: string): URL {
  return new URL('file://' + encodeURI(p));
}

const URLx = globalThis.URL;
const URLSearchParamsx = globalThis.URLSearchParams;
export { URLx as URL, URLSearchParamsx as URLSearchParams };
export default { fileURLToPath, pathToFileURL, URL: URLx, URLSearchParams: URLSearchParamsx };
