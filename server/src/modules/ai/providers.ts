// Постачальники ШІ-розпізнавання (ТЗ §30.3): у веб-версії — на сервері.
//  • demo — навчальна заглушка за кольором кадру: НЕ розпізнає видів, лише проганяє весь процес
//    (гіпотези, поріг, підтвердження агрономом, метрики). Це явно показується користувачу.
//  • kindwise — crop.health (хвороби), insect.id (шкідники), plant.id (бур’яни) за ключем AI_API_KEY.
//  • http — власна модель коледжу за простим JSON-контрактом (docs/API.md, розділ «ШІ»).
//  • gemini — мультимодальна модель Google Gemini з ключем ШІ-консультанта (вмикає адміністратор):
//    модель обирає лише з записів визначника RODIVA й повертає структурований JSON.
// Фото передається вже очищеним від EXIF; геолокація зовнішнім сервісам не передається (ТЗ §30.6).
import { config } from '../../config.js';
import { geminiGenerate, ConsultantError } from '../consultant/providers.js';
import { consultantAllowed, loadConsultant, type ConsultantSettings } from '../consultant/settings.js';
import { GUIDE_KINDS, hexToHsv, hueBin, type AiTask, type GuideEntryPublic, type PhotoFeatures, type RawPrediction } from '../../../../shared/src/guide.js';

export interface AiInput {
  task: AiTask;
  image: Buffer;
  mime: string;
  features: PhotoFeatures | null;
}

export interface AiOutput {
  model: { name: string; version: string; task: 'pest' | 'disease' | 'weed' | 'any' };
  predictions: RawPrediction[];
  /** імовірність, що на фото рослина/комаха (якщо сервіс її дає) */
  subject_probability?: number | null;
}

export interface AiProvider {
  id: 'demo' | 'kindwise' | 'http' | 'gemini';
  /** зовнішній сервіс, якому передається фото (для попередження користувача) */
  external: string | null;
  demo: boolean;
  classify(input: AiInput, entries: GuideEntryPublic[], signal: AbortSignal): Promise<AiOutput>;
}

export class AiServiceError extends Error {}

// ── Демо-модель за кольором ─────────────────────────────────────────────────
const DEMO_VERSION = '0.1.0-demo';

/** 13 ознак: 12 кошиків відтінку (частки насичених пікселів) + частка ненасичених (білий/сірий/чорний). */
function paletteVector(main: string, accent: string): number[] {
  const vec = new Array(13).fill(0);
  for (const [hex, w] of [[main, 0.65], [accent, 0.35]] as const) {
    const c = hexToHsv(hex);
    if (c.s < 0.2 || c.v < 0.15) vec[12] += w;
    else vec[hueBin(c.h)] += w;
  }
  return vec;
}

function photoVector(f: PhotoFeatures): number[] {
  const hue = (f.hue ?? []).slice(0, 12).map((x) => (Number.isFinite(x) && x > 0 ? x : 0));
  while (hue.length < 12) hue.push(0);
  const sat = hue.reduce((a, b) => a + b, 0);
  const neutral = Math.max(0, 1 - Math.min(1, sat));
  return [...hue, neutral];
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export function demoClassify(task: AiTask, features: PhotoFeatures | null, entries: GuideEntryPublic[]): RawPrediction[] {
  if (!features) return [];
  const pool = entries.filter((e) => e.illustration && (task === 'unknown' || e.kind === task));
  if (!pool.length) return [];
  const pv = photoVector(features);
  // Фонову зелень рослин прибираємо, щоб порівнювати саме «об’єкт» (плями, комаху, суцвіття)
  const greenBins = [2, 3, 4];
  const object = pv.map((x, i) => (greenBins.includes(i) ? x * 0.25 : x));
  const sims = pool.map((e) => ({ e, s: cosine(object, paletteVector(e.illustration!.main, e.illustration!.accent).map((x, i) => (greenBins.includes(i) ? x * 0.25 : x))) }));
  const max = Math.max(...sims.map((x) => x.s));
  const exps = sims.map((x) => ({ e: x.e, w: Math.exp(10 * (x.s - max)) }));
  const total = exps.reduce((a, b) => a + b.w, 0);
  // Обережність: розмите чи темне фото знижує впевненість
  const penalty = (features.sharpness < 60 ? 0.6 : 1) * (features.brightness < 50 || features.brightness > 225 ? 0.6 : 1) * (features.plant_share < 0.05 ? 0.5 : 1);
  return exps
    .map((x) => ({ name: x.e.name, latin: x.e.latin, score: Math.min(0.9, (x.w / total) * penalty) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

const demoProvider: AiProvider = {
  id: 'demo',
  external: null,
  demo: true,
  async classify(input, entries) {
    return { model: { name: 'rodiva-demo-colour', version: DEMO_VERSION, task: input.task === 'unknown' ? 'any' : input.task }, predictions: demoClassify(input.task, input.features, entries) };
  }
};

// ── Kindwise (crop.health / insect.id / plant.id) ───────────────────────────
async function postJson(url: string, body: unknown, headers: Record<string, string>, signal: AbortSignal): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  } catch (e) {
    if ((e as Error).name === 'AbortError' || signal.aborted) throw new AiServiceError('Сервіс розпізнавання не відповів вчасно');
    throw new AiServiceError('Сервіс розпізнавання недоступний');
  }
  if (res.status === 401 || res.status === 403) throw new AiServiceError('Сервіс розпізнавання відхилив ключ доступу — зверніться до адміністратора');
  if (res.status === 429) throw new AiServiceError('Вичерпано ліміт запитів до сервісу розпізнавання — спробуйте пізніше');
  if (!res.ok) throw new AiServiceError(`Сервіс розпізнавання повернув помилку (${res.status})`);
  try {
    return await res.json();
  } catch {
    throw new AiServiceError('Сервіс розпізнавання повернув некоректну відповідь');
  }
}

/** Розбір відповіді Kindwise v1/v3: result.disease | result.classification → suggestions[]. */
export function parseKindwise(json: any): { predictions: RawPrediction[]; version: string; subject: number | null } {
  const r = json?.result ?? {};
  const list: any[] = r.disease?.suggestions ?? r.classification?.suggestions ?? [];
  const predictions = list.slice(0, 10).map((s: any) => ({
    name: String(s.details?.common_names?.[0] ?? s.name ?? ''),
    latin: s.scientific_name ? String(s.scientific_name) : s.name ? String(s.name) : null,
    score: Number(s.probability) || 0,
    refs: Array.isArray(s.similar_images) ? s.similar_images.map((i: any) => String(i.url_small ?? i.url ?? '')).filter(Boolean) : []
  })).filter((p) => p.name || p.latin);
  const subj = r.is_plant?.probability ?? r.is_insect?.probability ?? null;
  return { predictions, version: String(json?.model_version ?? 'unknown'), subject: subj === null ? null : Number(subj) };
}

const kindwiseProvider: AiProvider = {
  id: 'kindwise',
  external: 'Kindwise (crop.health / insect.id / plant.id)',
  demo: false,
  async classify(input, _entries, signal) {
    if (!config.aiApiKey) throw new AiServiceError('Сервіс розпізнавання не налаштовано (немає ключа)');
    const image = `data:${input.mime};base64,${input.image.toString('base64')}`;
    const targets: Array<{ kind: 'disease' | 'pest' | 'weed'; url: string }> = [];
    if (input.task === 'disease' || input.task === 'unknown') targets.push({ kind: 'disease', url: config.kindwiseCropUrl });
    if (input.task === 'pest' || input.task === 'unknown') targets.push({ kind: 'pest', url: config.kindwiseInsectUrl });
    if (input.task === 'weed' || input.task === 'unknown') targets.push({ kind: 'weed', url: config.kindwisePlantUrl });
    const results = await Promise.all(targets.map(async (t) => ({ t, r: parseKindwise(await postJson(t.url, { images: [image], similar_images: true }, { 'Api-Key': config.aiApiKey }, signal)) })));
    const predictions = results.flatMap((x) => x.r.predictions);
    const version = results.map((x) => `${x.t.kind}:${x.r.version}`).join('+');
    const subj = results.map((x) => x.r.subject).filter((x): x is number => x !== null);
    return { model: { name: 'kindwise', version, task: input.task === 'unknown' ? 'any' : input.task }, predictions, subject_probability: subj.length ? Math.max(...subj) : null };
  }
};

// ── Власна модель коледжу (HTTP) ─────────────────────────────────────────────
const httpProvider: AiProvider = {
  id: 'http',
  external: null,
  demo: false,
  async classify(input, _entries, signal) {
    if (!config.aiApiUrl) throw new AiServiceError('Адресу моделі не налаштовано (AI_API_URL)');
    const json = await postJson(config.aiApiUrl, { task: input.task, mime: input.mime, image_base64: input.image.toString('base64') }, config.aiApiKey ? { Authorization: `Bearer ${config.aiApiKey}` } : {}, signal);
    const preds = Array.isArray(json?.predictions) ? json.predictions : [];
    return {
      model: { name: String(json?.model?.name ?? 'college-model'), version: String(json?.model?.version ?? 'unknown'), task: input.task === 'unknown' ? 'any' : input.task },
      predictions: preds.slice(0, 10).map((p: any) => ({ name: String(p.name ?? p.class_id ?? p.latin ?? ''), latin: p.latin ? String(p.latin) : null, score: Number(p.score ?? p.probability) || 0 })).filter((p: RawPrediction) => p.name),
      subject_probability: json?.subject_probability ?? null
    };
  }
};

// ── Google Gemini (ключ і модель ШІ-консультанта) ──────────────────────────
const TASK_TEXT: Record<string, string> = { disease: 'хворобу', pest: 'шкідника', weed: 'бур’ян', unknown: 'хворобу, шкідника або бур’ян' };

/** Розбір JSON-відповіді Gemini: { subject_probability, predictions: [{ name, latin, probability }] }. */
export function parseGeminiScan(text: string): { predictions: RawPrediction[]; subject: number | null } {
  let j: any;
  try {
    j = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new AiServiceError('Модель повернула некоректну відповідь');
  }
  const list: any[] = Array.isArray(j?.predictions) ? j.predictions : [];
  const predictions = list.slice(0, 5).map((p) => ({
    name: String(p?.name ?? '').slice(0, 120),
    latin: p?.latin ? String(p.latin).slice(0, 120) : null,
    score: Math.min(1, Math.max(0, Number(p?.probability) || 0))
  })).filter((p) => p.name || p.latin);
  const sp = Number(j?.subject_probability);
  return { predictions, subject: Number.isFinite(sp) ? Math.min(1, Math.max(0, sp)) : null };
}

function geminiProvider(s: ConsultantSettings): AiProvider {
  return {
    id: 'gemini',
    external: 'Google Gemini (Google LLC)',
    demo: false,
    async classify(input, entries, signal) {
      const pool = entries.filter((e) => input.task === 'unknown' || e.kind === input.task).slice(0, 150);
      const list = pool.map((e) => `- ${e.name} (${e.latin})`).join('\n');
      try {
        const r = await geminiGenerate(
          s,
          {
            systemInstruction: { parts: [{ text: 'Ти — фітопатолог і ентомолог. Визначаєш за фото проблему польової культури лише з переліку визначника. Не вигадуй назв поза переліком. Імовірності — твоя чесна оцінка; якщо на фото не рослина чи комаха або якість погана — низькі значення.' }] },
            contents: [{ role: 'user', parts: [
              { inlineData: { mimeType: input.mime, data: input.image.toString('base64') } },
              { text: `Що на фото: ${TASK_TEXT[input.task] ?? TASK_TEXT.unknown}? Обери до 3 найімовірніших варіантів з переліку (назва — точно як у переліку):\n${list}` }
            ] }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 2048,
              responseMimeType: 'application/json',
              responseSchema: {
                type: 'OBJECT',
                properties: {
                  subject_probability: { type: 'NUMBER' },
                  predictions: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, latin: { type: 'STRING' }, probability: { type: 'NUMBER' } }, required: ['name', 'probability'] } }
                },
                required: ['predictions']
              }
            }
          },
          signal
        );
        const parsed = parseGeminiScan(r.text);
        return { model: { name: 'gemini', version: s.model, task: input.task === 'unknown' ? 'any' : input.task }, predictions: parsed.predictions, subject_probability: parsed.subject };
      } catch (e) {
        if (e instanceof ConsultantError) throw new AiServiceError(e.message);
        throw e;
      }
    }
  };
}

/**
 * Чинний постачальник з урахуванням налаштувань адміністратора (Gemini для фото вмикається там).
 * Студентам Gemini — лише якщо адміністратор підтвердив, що їм є 18 (умови Gemini API), інакше — типовий постачальник.
 */
export async function activeProvider(role?: string): Promise<AiProvider | null> {
  if (config.aiProvider !== 'off') {
    const s = await loadConsultant().catch(() => null);
    if (s && s.photos && s.provider === 'gemini' && s.key && (!role || consultantAllowed(s, role))) return geminiProvider(s);
  }
  return currentProvider();
}

export function currentProvider(): AiProvider | null {
  switch (config.aiProvider) {
    case 'off':
      return null;
    case 'kindwise':
      return kindwiseProvider;
    case 'http':
      return httpProvider;
    default:
      return demoProvider;
  }
}

export const kindsForTask = (t: AiTask): string[] => (t === 'unknown' ? GUIDE_KINDS.map((k) => k.id) : [t]);
