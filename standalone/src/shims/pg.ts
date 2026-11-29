// Автономна версія: заміна пакета pg — у браузері працює лише вбудована база MiniSQL.
export class Pool {
  constructor() {
    throw new Error('PostgreSQL недоступний в автономній версії — використовується вбудована база');
  }
}
export const types = {
  setTypeParser(): void {
    /* типи MiniSQL уже відповідають налаштуванням node-postgres */
  }
};
export default { Pool, types };
