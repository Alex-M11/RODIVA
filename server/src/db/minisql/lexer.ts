// MiniSQL — вбудований рушій SQL для автономної версії RODIVA (працює в браузері без сервера).
// Лексер діалекту PostgreSQL у межах, які використовує застосунок.

export type TokKind = 'ident' | 'qident' | 'num' | 'str' | 'param' | 'op' | 'eof';

export interface Token {
  k: TokKind;
  v: string; // ident — у нижньому регістрі; qident/str — як є; op — оператор
  pos: number;
}

const OPS = ['::', '->>', '->', '#>>', '#>', '@>', '<@', '<=', '>=', '<>', '!=', '||', '=>', '!~*', '!~', '~*', '?|', '?&'];
const SINGLE = '(),;.=<>+-*/%~[]:?^|&@#';

export class SqlSyntaxError extends Error {
  code = '42601';
}

export function lex(sql: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    // пробіли
    if (c === ' ' || c === '\n' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    // коментарі
    if (c === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    const start = i;
    // рядок '...' або E'...'
    if (c === "'" || ((c === 'E' || c === 'e') && sql[i + 1] === "'")) {
      const escapes = c !== "'";
      i += escapes ? 2 : 1;
      let s = '';
      while (i < n) {
        const ch = sql[i];
        if (ch === "'") {
          if (sql[i + 1] === "'") {
            s += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (escapes && ch === '\\' && i + 1 < n) {
          const e = sql[i + 1];
          s += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e;
          i += 2;
          continue;
        }
        s += ch;
        i++;
      }
      out.push({ k: 'str', v: s, pos: start });
      continue;
    }
    // $1 — параметр; $$...$$ або $tag$...$tag$ — рядок
    if (c === '$') {
      if (/[0-9]/.test(sql[i + 1] ?? '')) {
        i++;
        let d = '';
        while (i < n && /[0-9]/.test(sql[i])) d += sql[i++];
        out.push({ k: 'param', v: d, pos: start });
        continue;
      }
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) throw new SqlSyntaxError('Незакритий рядок у доларових лапках');
        out.push({ k: 'str', v: sql.slice(i + tag.length, end), pos: start });
        i = end + tag.length;
        continue;
      }
    }
    // число
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(sql[i + 1] ?? ''))) {
      let d = '';
      while (i < n && /[0-9.]/.test(sql[i])) {
        if (sql[i] === '.' && sql[i + 1] === '.') break;
        d += sql[i++];
      }
      if ((sql[i] === 'e' || sql[i] === 'E') && /[-+0-9]/.test(sql[i + 1] ?? '')) {
        d += sql[i++];
        if (sql[i] === '-' || sql[i] === '+') d += sql[i++];
        while (i < n && /[0-9]/.test(sql[i])) d += sql[i++];
      }
      out.push({ k: 'num', v: d, pos: start });
      continue;
    }
    // "ідентифікатор у лапках"
    if (c === '"') {
      const end = sql.indexOf('"', i + 1);
      if (end < 0) throw new SqlSyntaxError('Незакритий ідентифікатор');
      out.push({ k: 'qident', v: sql.slice(i + 1, end), pos: start });
      i = end + 1;
      continue;
    }
    // ідентифікатор / ключове слово
    if (/[A-Za-z_\u0080-￿]/.test(c)) {
      let s = '';
      while (i < n && /[A-Za-z0-9_$\u0080-￿]/.test(sql[i])) s += sql[i++];
      out.push({ k: 'ident', v: s.toLowerCase(), pos: start });
      continue;
    }
    // оператори
    let op = OPS.find((o) => sql.startsWith(o, i));
    if (!op && SINGLE.includes(c)) op = c;
    if (!op) throw new SqlSyntaxError(`Неочікуваний символ «${c}» у позиції ${i}`);
    out.push({ k: 'op', v: op, pos: start });
    i += op.length;
  }
  out.push({ k: 'eof', v: '', pos: n });
  return out;
}
