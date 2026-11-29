// Виклики моделей ШІ-консультанта — лише з сервера.
//  • Gemini API: ключ у заголовку x-goog-api-key (не в адресі — адреси потрапляють у журнали проксі й серверів);
//  • OpenAI-сумісний сервер (Ollama, LM Studio, vLLM…): POST {base}/chat/completions.
// Тіло відповіді сервісу користувачу не показується (там можуть бути службові подробиці) — лише зрозуміле
// пояснення; у журнал сервера — код і коротке повідомлення, без ключа.
import { config } from '../../config.js';
import type { ChatTurn } from '../../../../shared/src/consultant.js';
import type { ConsultantSettings } from './settings.js';

export type ConsultantErrorCode = 'config' | 'auth' | 'model' | 'quota' | 'blocked' | 'unavailable' | 'timeout' | 'bad_response';

export class ConsultantError extends Error {
  constructor(message: string, public code: ConsultantErrorCode) {
    super(message);
  }
}

export interface ModelAnswer {
  text: string;
  truncated: boolean;
  model: string;
  usage: { input: number | null; output: number | null };
}

async function postJson(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal, who: string): Promise<{ status: number; json: any }> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal, redirect: 'error' });
  } catch (e) {
    if (signal.aborted || (e as Error).name === 'AbortError' || (e as Error).name === 'TimeoutError') throw new ConsultantError(`${who} не відповів вчасно — спробуйте ще раз або коротше питання`, 'timeout');
    throw new ConsultantError(`${who} недоступний (немає з’єднання)`, 'unavailable');
  }
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* не JSON */
  }
  if (!res.ok) {
    const detail = String(json?.error?.message ?? json?.error ?? '').replace(/\s+/g, ' ').slice(0, 200);
    console.warn(`[consultant] ${who}: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`);
  }
  return { status: res.status, json };
}

function httpError(status: number, json: any, who: string, model: string): ConsultantError {
  const msg = String(json?.error?.message ?? '');
  if (status === 400 && /api key/i.test(msg)) return new ConsultantError(`${who} відхилив ключ доступу — перевірте ключ у налаштуваннях`, 'auth');
  if (status === 401 || status === 403) return new ConsultantError(`${who} відхилив ключ доступу або для нього не ввімкнено API — зверніться до адміністратора`, 'auth');
  if (status === 404) return new ConsultantError(`Модель «${model}» не знайдено — перевірте назву моделі в налаштуваннях`, 'model');
  if (status === 429) return new ConsultantError(`Вичерпано ліміт запитів до ${who} — спробуйте пізніше`, 'quota');
  if (status >= 500) return new ConsultantError(`${who} тимчасово недоступний (${status})`, 'unavailable');
  return new ConsultantError(`${who} відхилив запит (${status})`, 'bad_response');
}

const BLOCKED = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION', 'IMAGE_SAFETY']);

/** Низькорівневий виклик Gemini generateContent (спільний для консультанта й ШІ-сканера). */
export async function geminiGenerate(s: Pick<ConsultantSettings, 'key' | 'model'>, body: unknown, signal: AbortSignal): Promise<{ text: string; finish: string | null; usage: ModelAnswer['usage'] }> {
  if (!s.key) throw new ConsultantError('Не задано ключ Gemini API', 'config');
  if (!/^[A-Za-z0-9._-]{2,80}$/.test(s.model)) throw new ConsultantError('Некоректна назва моделі', 'config');
  const url = `${config.geminiApiBase.replace(/\/+$/, '')}/models/${encodeURIComponent(s.model)}:generateContent`;
  const { status, json } = await postJson(url, { 'x-goog-api-key': s.key }, body, signal, 'Gemini');
  if (status !== 200) throw httpError(status, json, 'Gemini', s.model);
  if (json?.promptFeedback?.blockReason) throw new ConsultantError('Запит заблоковано фільтрами безпеки моделі — переформулюйте питання', 'blocked');
  const cand = json?.candidates?.[0];
  const parts: any[] = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
  const text = parts.filter((p) => typeof p?.text === 'string' && !p.thought).map((p) => p.text).join('').trim();
  const finish = typeof cand?.finishReason === 'string' ? cand.finishReason : null;
  if (!text) {
    if (finish && BLOCKED.has(finish)) throw new ConsultantError('Модель не відповіла через свої фільтри безпеки — переформулюйте питання', 'blocked');
    throw new ConsultantError('Модель повернула порожню відповідь — спробуйте ще раз', 'bad_response');
  }
  const um = json?.usageMetadata ?? {};
  return { text, finish, usage: { input: Number(um.promptTokenCount) || null, output: Number(um.candidatesTokenCount) || null } };
}

export async function askModel(s: ConsultantSettings, system: string, turns: ChatTurn[], signal: AbortSignal): Promise<ModelAnswer> {
  if (s.provider === 'gemini') {
    const r = await geminiGenerate(
      s,
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: turns.map((t) => ({ role: t.role === 'user' ? 'user' : 'model', parts: [{ text: t.text }] })),
        generationConfig: { temperature: 0.4, maxOutputTokens: 4096 }
      },
      signal
    );
    return { text: r.text, truncated: r.finish === 'MAX_TOKENS', model: s.model, usage: r.usage };
  }
  if (s.provider === 'openai') {
    if (!s.baseUrl) throw new ConsultantError('Не задано адресу сервера моделі', 'config');
    if (!s.model) throw new ConsultantError('Не задано назву моделі', 'config');
    const { status, json } = await postJson(
      `${s.baseUrl}/chat/completions`,
      s.key ? { Authorization: `Bearer ${s.key}` } : {},
      { model: s.model, messages: [{ role: 'system', content: system }, ...turns.map((t) => ({ role: t.role, content: t.text }))], temperature: 0.4, max_tokens: 1500, stream: false },
      signal,
      'Сервер моделі'
    );
    if (status !== 200) throw httpError(status, json, 'Сервер моделі', s.model);
    const choice = json?.choices?.[0];
    const text = String(choice?.message?.content ?? '').trim();
    if (!text) throw new ConsultantError('Модель повернула порожню відповідь — спробуйте ще раз', 'bad_response');
    return {
      text,
      truncated: choice?.finish_reason === 'length',
      model: String(json?.model ?? s.model).slice(0, 100),
      usage: { input: Number(json?.usage?.prompt_tokens) || null, output: Number(json?.usage?.completion_tokens) || null }
    };
  }
  throw new ConsultantError('ШІ-консультанта вимкнено', 'config');
}

/** Пробний запит під час збереження налаштувань. */
export async function testModel(s: ConsultantSettings, timeoutMs = 30000): Promise<{ ms: number; model: string; sample: string }> {
  const started = Date.now();
  const r = await askModel(s, 'Ти перевіряєш з’єднання. Відповідай одним коротким реченням українською.', [{ role: 'user', text: 'Скажи, що з’єднання працює.' }], AbortSignal.timeout(timeoutMs));
  return { ms: Date.now() - started, model: r.model, sample: r.text.slice(0, 120) };
}
