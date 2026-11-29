import { createStore } from './store.js';
import { STANDALONE } from './standalone.js';

// Автономна версія: «сервер» працює в цій самій вкладці — він доступний і без інтернету.
export const onlineStore = createStore<boolean>(typeof navigator === 'undefined' || STANDALONE ? true : navigator.onLine);

if (typeof window !== 'undefined' && !STANDALONE) {
  window.addEventListener('online', () => onlineStore.set(true));
  window.addEventListener('offline', () => onlineStore.set(false));
}
