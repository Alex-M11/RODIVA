// Довідник-визначник шкідників, хвороб і бур’янів (ТЗ §30.2, §32.1) і спільна логіка ШІ-підказок (§30, §27.3).
// Визначник працює без ШІ та інтернету: користувач відмічає ознаки — записи ранжуються за збігом.
// ШІ лише пропонує до трьох гіпотез з упевненістю; нижче порогу — «не вдалося розпізнати» і визначник.

export type GuideKind = 'pest' | 'disease' | 'weed';
export const GUIDE_KINDS: Array<{ id: GuideKind; title: string; plural: string; category: 'pest' | 'disease' | 'weed' }> = [
  { id: 'pest', title: 'Шкідник', plural: 'Шкідники', category: 'pest' },
  { id: 'disease', title: 'Хвороба', plural: 'Хвороби', category: 'disease' },
  { id: 'weed', title: 'Бур’ян', plural: 'Бур’яни', category: 'weed' }
];
export const guideKindTitle = (k: string): string => GUIDE_KINDS.find((x) => x.id === k)?.title ?? k;

/** Напрям розпізнавання, який обирає користувач у сканері (або «не знаю»). */
export type AiTask = GuideKind | 'unknown';
export const AI_TASKS: Array<{ id: AiTask; title: string; hint: string }> = [
  { id: 'pest', title: 'Шкідник', hint: 'Комаха, личинка або характерні погризи' },
  { id: 'disease', title: 'Хвороба', hint: 'Плями, наліт, іржасті подушечки на листках чи колосі' },
  { id: 'weed', title: 'Бур’ян', hint: 'Незнайома рослина серед культури' },
  { id: 'unknown', title: 'Не знаю', hint: 'Система спробує всі напрями' }
];

/** Ознаки для визначника. group: де помітно / як виглядає. */
export interface GuideTrait {
  id: string;
  kind: GuideKind | 'any';
  group: 'where' | 'look';
  title: string;
}

export const GUIDE_TRAITS: GuideTrait[] = [
  // де помітно
  { id: 'on_leaf', kind: 'any', group: 'where', title: 'На листках' },
  { id: 'on_stem', kind: 'any', group: 'where', title: 'На стеблі, у стеблі' },
  { id: 'on_ear', kind: 'any', group: 'where', title: 'На колосі, суцвітті, бутонах' },
  { id: 'on_root', kind: 'any', group: 'where', title: 'Корені, підземна частина' },
  // шкідники
  { id: 'insect_visible', kind: 'pest', group: 'look', title: 'Видно комаху (дорослу)' },
  { id: 'larva_visible', kind: 'pest', group: 'look', title: 'Видно личинку чи гусеницю' },
  { id: 'hard_wings', kind: 'pest', group: 'look', title: 'Жук із твердими надкрилами' },
  { id: 'shield_body', kind: 'pest', group: 'look', title: 'Плаский клоп зі щитком на спині' },
  { id: 'striped', kind: 'pest', group: 'look', title: 'Смугасте забарвлення' },
  { id: 'small_glossy', kind: 'pest', group: 'look', title: 'Дрібний (2–3 мм), блискучий темний' },
  { id: 'holes_eaten', kind: 'pest', group: 'look', title: 'Листки обгризені, з дірками' },
  { id: 'stem_tunnel', kind: 'pest', group: 'look', title: 'Ходи в стеблі, злами, буровиння' },
  { id: 'grain_damage', kind: 'pest', group: 'look', title: 'Пошкоджене чи виїдене зерно' },
  { id: 'buds_damaged', kind: 'pest', group: 'look', title: 'Пошкоджені бутони' },
  // хвороби
  { id: 'brown_spots', kind: 'disease', group: 'look', title: 'Бурі чи коричневі плями' },
  { id: 'dark_dots', kind: 'disease', group: 'look', title: 'Чорні крапки всередині плям' },
  { id: 'orange_pustules', kind: 'disease', group: 'look', title: 'Руді (іржасті) подушечки, пил на пальцях' },
  { id: 'white_coating', kind: 'disease', group: 'look', title: 'Білий борошнистий наліт' },
  { id: 'pink_coating', kind: 'disease', group: 'look', title: 'Рожево-оранжевий наліт, знебарвлені колоски' },
  { id: 'pale_halo', kind: 'disease', group: 'look', title: 'Пляма з блідою облямівкою' },
  { id: 'spreads_wet', kind: 'disease', group: 'look', title: 'Швидко поширюється у вологу погоду' },
  // бур’яни
  { id: 'broadleaf', kind: 'weed', group: 'look', title: 'Дводольний, широкі листки' },
  { id: 'grass', kind: 'weed', group: 'look', title: 'Злаковий (вузькі листки, стебло-соломина)' },
  { id: 'dissected_leaves', kind: 'weed', group: 'look', title: 'Сильно розсічені (перисті) листки' },
  { id: 'spiny_leaves', kind: 'weed', group: 'look', title: 'Колючі зубчасті листки' },
  { id: 'mealy_coating', kind: 'weed', group: 'look', title: 'Сизий борошнистий наліт на листках' },
  { id: 'red_root', kind: 'weed', group: 'look', title: 'Червоно-рожевий корінь' },
  { id: 'creeping_roots', kind: 'weed', group: 'look', title: 'Повзучі корені чи кореневища, росте куртинами' },
  { id: 'bristly_panicle', kind: 'weed', group: 'look', title: 'Щетиниста колосоподібна волоть' },
  { id: 'pink_flowers', kind: 'weed', group: 'look', title: 'Рожево-фіолетові кошики' }
];

export const traitTitle = (id: string): string => GUIDE_TRAITS.find((t) => t.id === id)?.title ?? id;

/** Тип схематичного малюнка (не фото) і кольори. Еталонні фото коледжу додаються окремо. */
export type IllustrationType =
  | 'beetle_striped' | 'beetle_small' | 'beetle_hairy' | 'shield_bug' | 'stem_borer'
  | 'leaf_spots' | 'leaf_pustules' | 'leaf_coating' | 'ear_blight' | 'compound_leaf_blight'
  | 'weed_dissected' | 'weed_spiny' | 'weed_rhombic' | 'weed_oval' | 'grass_rhizome' | 'grass_panicle';

export interface Illustration {
  type: IllustrationType;
  /** основний і додатковий кольори (#rrggbb) — ними ж користується демо-модель для зіставлення за кольором */
  main: string;
  accent: string;
}

export interface GuideEntryPublic {
  id: string;
  kind: GuideKind;
  name: string;
  latin: string;
  aliases: string[];
  crops: string[];
  traits: string[];
  summary: string;
  features: string;
  confusions: string | null;
  harm: string | null;
  timing: string | null;
  threshold: string | null;
  threshold_source: { id: string; title: string; url: string | null } | null;
  ipm: string;
  regulated: boolean;
  illustration: Illustration | null;
  photo_ids: string[];
  status: 'demo' | 'reviewed' | 'retired';
  reviewed_at: string | null;
  reviewer_name: string | null;
  source: { id: string; title: string; url: string | null; checked_at: string | null } | null;
  version: number;
  updated_at: string;
}

export interface GuideQuery {
  kind?: GuideKind | '';
  crop?: string;
  traits?: string[];
  q?: string;
}

const norm = (s: string): string => s.toLowerCase().replace(/[’'`ʼ]/g, '’').replace(/\s+/g, ' ').trim();

/**
 * Ранжування визначника: частка відмічених ознак, що збігаються із записом (без ваг — прозоро для студента).
 * Без ознак — усі записи за назвою. Пошук — за назвою, латиною, синонімами.
 */
export function rankGuide<T extends Pick<GuideEntryPublic, 'id' | 'kind' | 'name' | 'latin' | 'aliases' | 'crops' | 'traits' | 'status'>>(entries: T[], q: GuideQuery): Array<T & { score: number; matched: string[] }> {
  const traits = (q.traits ?? []).filter(Boolean);
  const text = q.q ? norm(q.q) : '';
  const out: Array<T & { score: number; matched: string[] }> = [];
  for (const e of entries) {
    if (e.status === 'retired') continue;
    if (q.kind && e.kind !== q.kind) continue;
    if (q.crop && e.crops.length && !e.crops.includes(q.crop)) continue;
    if (text && ![e.name, e.latin, ...e.aliases].some((s) => norm(s).includes(text))) continue;
    const matched = traits.filter((t) => e.traits.includes(t));
    if (traits.length && !matched.length) continue;
    out.push({ ...e, score: traits.length ? matched.length / traits.length : 0, matched });
  }
  return out.sort((a, b) => b.score - a.score || b.matched.length - a.matched.length || a.name.localeCompare(b.name, 'uk'));
}

/** Нормалізація наукової назви: без авторів, дужок і «spp.»; рід + вид у нижньому регістрі. */
export function sciKey(name: string): { genus: string; species: string | null } {
  const clean = name.replace(/\(.*?\)/g, ' ').replace(/[^A-Za-z\s.-]/g, ' ').trim().split(/\s+/);
  const genus = (clean[0] ?? '').toLowerCase();
  const sp = clean[1] && !/^(spp?\.?|l\.?)$/i.test(clean[1]) && /^[a-z-]+$/.test(clean[1]) ? clean[1].toLowerCase() : null;
  return { genus, species: sp };
}

/**
 * Зіставлення назви від моделі з записом визначника: точний вид (латина чи синонім), а для записів на рівні роду
 * («Setaria spp.») — збіг роду. Українські назви — без урахування регістру.
 */
export function matchGuideEntry<T extends Pick<GuideEntryPublic, 'id' | 'name' | 'latin' | 'aliases'>>(name: string, entries: T[]): T | null {
  if (!name) return null;
  const n = norm(name);
  const byUa = entries.find((e) => norm(e.name) === n || e.aliases.some((a) => norm(a) === n));
  if (byUa) return byUa;
  const k = sciKey(name);
  if (!k.genus) return null;
  for (const e of entries) {
    for (const s of [e.latin, ...e.aliases]) {
      const ek = sciKey(s);
      if (ek.genus !== k.genus) continue;
      if (ek.species && k.species && ek.species === k.species) return e;
      if (!ek.species) return e;
    }
  }
  return null;
}

/** Поріг упевненості за замовчуванням (ТЗ §30.5: «наприклад 60 %»). */
export const AI_DEFAULT_THRESHOLD = 0.6;
export const AI_MAX_HYPOTHESES = 3;

export interface RawPrediction {
  name: string;
  latin?: string | null;
  score: number;
  /** зовнішні еталонні зображення (посилання), якщо їх дає сервіс */
  refs?: string[];
}

export interface Hypothesis {
  rank: number;
  name: string;
  latin: string | null;
  confidence: number;
  guide_id: string | null;
  kind: GuideKind | null;
  refs: string[];
}

/** Зводить сирі передбачення до ≤3 гіпотез, об’єднуючи дублікати одного запису визначника. */
export function toHypotheses<T extends Pick<GuideEntryPublic, 'id' | 'kind' | 'name' | 'latin' | 'aliases'>>(raw: RawPrediction[], entries: T[]): Hypothesis[] {
  const merged = new Map<string, Hypothesis>();
  for (const p of raw) {
    if (!(p.score > 0)) continue;
    const e = matchGuideEntry(p.latin ?? p.name, entries) ?? matchGuideEntry(p.name, entries);
    const key = e ? `g:${e.id}` : `x:${norm(p.latin ?? p.name)}`;
    const prev = merged.get(key);
    const conf = Math.min(1, Math.max(0, p.score));
    if (prev) {
      prev.confidence = Math.min(1, prev.confidence + conf);
      continue;
    }
    merged.set(key, { rank: 0, name: e?.name ?? p.name, latin: e?.latin ?? p.latin ?? null, confidence: conf, guide_id: e?.id ?? null, kind: (e as any)?.kind ?? null, refs: (p.refs ?? []).filter((u) => /^https:\/\//.test(u)).slice(0, 3) });
  }
  return [...merged.values()]
    .filter((h) => h.confidence >= 0.02) // мізерні «варіанти» не показуємо — вони лише заважають
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, AI_MAX_HYPOTHESES)
    .map((h, i) => ({ ...h, rank: i + 1, confidence: Math.round(h.confidence * 1000) / 1000 }));
}

export function isRecognized(h: Hypothesis[], threshold: number): boolean {
  return h.length > 0 && h[0].confidence >= threshold;
}

export const DETECTION_STATUS_TEXT: Record<string, string> = {
  hint: 'підказка',
  needs_review: 'на перевірці',
  confirmed: 'підтверджено',
  corrected: 'виправлено агрономом',
  rejected: 'відхилено',
  failed: 'не розпізнано'
};

/** Якість ШІ (ТЗ §24, §30.5): top-1 і top-3 точність на перевірених агрономом записах. */
export function aiQuality(rows: Array<{ status: string; verified_class: string | null; top: Array<{ guide_id: string | null }> }>): { verified: number; confirmed_share: number | null; top1: number | null; top3: number | null } {
  const verified = rows.filter((r) => ['confirmed', 'corrected', 'rejected'].includes(r.status));
  const withClass = verified.filter((r) => r.verified_class);
  const top1 = withClass.filter((r) => r.top[0]?.guide_id === r.verified_class).length;
  const top3 = withClass.filter((r) => r.top.slice(0, 3).some((h) => h.guide_id === r.verified_class)).length;
  const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : null);
  return {
    verified: verified.length,
    confirmed_share: pct(verified.filter((r) => r.status === 'confirmed').length, verified.length),
    top1: pct(top1, withClass.length),
    top3: pct(top3, withClass.length)
  };
}

/** Колірні ознаки кадру (рахує клієнт на зменшеній копії): частки насичених пікселів (S ≥ 0,2, V ≥ 0,15) у 12 кошиках відтінку по 30°; решта — ненасичені (білий, сірий, чорний). */
export interface PhotoFeatures {
  hue: number[];
  brightness: number;
  sharpness: number;
  plant_share: number;
  width?: number;
  height?: number;
}

export function hexToHsv(hex: string): { h: number; s: number; v: number } {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  const n = m ? parseInt(m[1], 16) : 0;
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max ? d / max : 0, v: max };
}

/** Кошик відтінку 0..11 (по 30°). */
export const hueBin = (h: number): number => Math.floor((((h % 360) + 360) % 360) / 30) % 12;

// ── Схематичні малюнки (SVG) ────────────────────────────────────────────────
// Прості умовні зображення ознак — щоб визначник працював офлайн і без чужих фото.
// Підписуються як «схема, не фото»; еталонні фото коледжу додає редактор довідника.

const esc = (s: string): string => s.replace(/[^#0-9a-fA-F]/g, '');

function leafBlade(fill: string): string {
  return `<path d="M10 92 C 45 60, 110 40, 152 26 C 120 52, 70 78, 14 98 Z" fill="${fill}" stroke="#3d6b2a" stroke-width="1.5"/><path d="M14 95 C 60 70, 110 46, 150 28" stroke="#2f5520" stroke-width="1" fill="none"/>`;
}

function beetle(cx: number, cy: number, rx: number, ry: number, body: string, head: string, extra = ''): string {
  const legs = [-1, 0, 1].map((i) => `<path d="M${cx - rx * 0.6} ${cy + i * ry * 0.45} l-${rx * 0.7} ${i * 6 - 4}" stroke="#222" stroke-width="2" fill="none"/><path d="M${cx + rx * 0.6} ${cy + i * ry * 0.45} l${rx * 0.7} ${i * 6 - 4}" stroke="#222" stroke-width="2" fill="none"/>`).join('');
  return `${legs}<ellipse cx="${cx}" cy="${cy - ry - 4}" rx="${rx * 0.45}" ry="${ry * 0.3}" fill="${head}" stroke="#222" stroke-width="1"/><ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${body}" stroke="#222" stroke-width="1.5"/><path d="M${cx} ${cy - ry} L${cx} ${cy + ry}" stroke="#222" stroke-width="1"/>${extra}`;
}

function weedStem(color: string, leaf: (x: number, y: number, dir: number, s: number) => string, flowers = ''): string {
  const leaves = [[80, 96, -1, 1], [80, 96, 1, 1], [80, 76, -1, 0.85], [80, 70, 1, 0.85], [80, 52, -1, 0.7], [80, 46, 1, 0.7], [80, 30, -1, 0.5], [80, 26, 1, 0.5]].map(([x, y, d, s]) => leaf(x, y, d, s)).join('');
  return `<path d="M80 112 L80 18" stroke="${color}" stroke-width="3"/>${leaves}${flowers}`;
}

export function illustrationSvg(ill: Illustration | null, label = 'Схема'): string {
  const main = esc(ill?.main ?? '#6b8e4e');
  const acc = esc(ill?.accent ?? '#3d6b2a');
  let body = '';
  switch (ill?.type) {
    case 'beetle_striped': {
      const stripes = [-14, -8, -2, 4, 10].map((dx) => `<path d="M${80 + dx} 44 Q ${80 + dx * 1.15} 64 ${80 + dx} 86" stroke="${acc}" stroke-width="2.4" fill="none"/>`).join('');
      body = `<rect width="160" height="120" fill="#e7efd9"/>${beetle(80, 66, 26, 22, main, '#d9822b', stripes)}<circle cx="74" cy="40" r="2" fill="#222"/><circle cx="86" cy="40" r="2" fill="#222"/><ellipse cx="128" cy="96" rx="14" ry="8" fill="#e0603a"/><circle cx="122" cy="94" r="1.5" fill="#222"/><circle cx="128" cy="92" r="1.5" fill="#222"/><circle cx="134" cy="94" r="1.5" fill="#222"/>`;
      break;
    }
    case 'beetle_small':
      body = `<rect width="160" height="120" fill="#eef2dc"/>${[[40, 40], [60, 30], [52, 58], [110, 36], [118, 62], [96, 84]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="9" fill="${acc}" stroke="#a88f16"/>`).join('')}${beetle(80, 62, 9, 12, main, main, `<ellipse cx="77" cy="57" rx="2" ry="4" fill="#fff" opacity=".5"/>`)}`;
      break;
    case 'beetle_hairy':
      body = `<rect width="160" height="120" fill="#efe8cf"/><path d="M30 110 L60 20" stroke="#c8b46a" stroke-width="3"/>${[24, 36, 48, 60, 72, 84].map((y, i) => `<ellipse cx="${60 - (y - 20) / 3 + (i % 2 ? 6 : -6)}" cy="${y}" rx="6" ry="9" fill="#d8c27a" stroke="#a68f45"/>`).join('')}${beetle(104, 66, 18, 22, main, acc, Array.from({ length: 14 }, (_, i) => `<path d="M${90 + (i % 7) * 4.5} ${52 + Math.floor(i / 7) * 22} l1 -3" stroke="#6b5a2a" stroke-width="1"/>`).join(''))}`;
      break;
    case 'shield_bug':
      body = `<rect width="160" height="120" fill="#ece6d4"/>${[-1, 0, 1].map((i) => `<path d="M58 ${66 + i * 12} l-18 ${i * 5 - 3}M102 ${66 + i * 12} l18 ${i * 5 - 3}" stroke="#3a2e1e" stroke-width="2"/>`).join('')}<path d="M80 26 L104 40 L110 72 L80 100 L50 72 L56 40 Z" fill="${main}" stroke="#3a2e1e" stroke-width="1.5"/><path d="M66 46 L94 46 L86 84 L80 90 L74 84 Z" fill="${acc}" opacity=".85"/>${[[62, 58], [98, 60], [70, 76], [92, 78], [80, 40]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="2" fill="#3a2e1e" opacity=".6"/>`).join('')}<path d="M74 26 l-8 -12M86 26 l8 -12" stroke="#3a2e1e" stroke-width="1.5"/>`;
      break;
    case 'stem_borer':
      body = `<rect width="160" height="120" fill="#eaf0dc"/><rect x="56" y="6" width="48" height="110" rx="10" fill="${main}" stroke="#5f7f34" stroke-width="1.5"/><path d="M56 40 h48M56 78 h48" stroke="#5f7f34"/><ellipse cx="80" cy="60" rx="14" ry="30" fill="#c9b98a" stroke="#8a7a4e"/><path d="M76 40 q 6 20 0 40" stroke="${acc}" stroke-width="9" stroke-linecap="round" fill="none"/>${[46, 54, 62, 70].map((y) => `<circle cx="${77 + (y % 3)}" cy="${y}" r="1.4" fill="#4a3a20"/>`).join('')}<circle cx="104" cy="70" r="5" fill="#8a7a4e"/><path d="M108 74 q 14 8 22 26" stroke="#b8a46a" stroke-width="3" fill="none" stroke-dasharray="3 3"/>`;
      break;
    case 'leaf_spots':
      body = `<rect width="160" height="120" fill="#f1f5ea"/>${leafBlade('#7fb35a')}${[[44, 76, 14], [78, 58, 18], [112, 42, 12]].map(([x, y, w]) => `<ellipse cx="${x}" cy="${y}" rx="${w}" ry="5" transform="rotate(-24 ${x} ${y})" fill="${main}" stroke="${acc}" stroke-width="1"/>${[-6, -2, 3, 7].map((d) => `<circle cx="${x + d}" cy="${y - d * 0.4}" r="1.2" fill="#111"/>`).join('')}`).join('')}`;
      break;
    case 'leaf_pustules':
      body = `<rect width="160" height="120" fill="#f1f5ea"/>${leafBlade('#86b85e')}${Array.from({ length: 22 }, (_, i) => { const t = (i * 37) % 100 / 100; const x = 22 + t * 120; const y = 90 - t * 58 + ((i * 13) % 9) - 4; return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${2 + (i % 3) * 0.6}" fill="${main}" stroke="${acc}" stroke-width=".6"/>`; }).join('')}`;
      break;
    case 'leaf_coating':
      body = `<rect width="160" height="120" fill="#eef3e6"/>${leafBlade('#7aa957')}${[[40, 80, 16], [76, 62, 20], [114, 44, 13]].map(([x, y, r]) => `<ellipse cx="${x}" cy="${y}" rx="${r}" ry="${r * 0.45}" transform="rotate(-24 ${x} ${y})" fill="${main}" opacity=".92"/><circle cx="${x + 4}" cy="${y - 1}" r="1.5" fill="${acc}"/>`).join('')}`;
      break;
    case 'ear_blight':
      body = `<rect width="160" height="120" fill="#f4f1e2"/><path d="M80 116 L80 70" stroke="#9aa85a" stroke-width="3"/>${Array.from({ length: 8 }, (_, i) => { const y = 70 - i * 7; const bad = i >= 2 && i <= 4; return `<ellipse cx="72" cy="${y}" rx="8" ry="5" fill="${bad ? main : '#c9c477'}" stroke="#8a8640"/><ellipse cx="88" cy="${y - 3}" rx="8" ry="5" fill="${bad ? main : '#c9c477'}" stroke="#8a8640"/>${bad ? `<circle cx="72" cy="${y}" r="2.4" fill="${acc}"/><circle cx="88" cy="${y - 3}" r="2.4" fill="${acc}"/>` : ''}`; }).join('')}${Array.from({ length: 8 }, (_, i) => `<path d="M${i % 2 ? 94 : 66} ${68 - i * 7} l${i % 2 ? 14 : -14} -8" stroke="#b9b46a" stroke-width="1"/>`).join('')}`;
      break;
    case 'compound_leaf_blight':
      body = `<rect width="160" height="120" fill="#eef3e6"/><path d="M80 116 L80 20" stroke="#5f8a3a" stroke-width="3"/>${[[56, 30], [104, 34], [50, 60], [110, 64], [56, 92], [104, 94], [80, 14]].map(([x, y], i) => `<ellipse cx="${x}" cy="${y}" rx="18" ry="11" fill="#79a852" stroke="#4d7a30"/>${i % 2 === 0 ? `<ellipse cx="${x + 3}" cy="${y}" rx="9" ry="6" fill="#cfe0a8"/><ellipse cx="${x + 3}" cy="${y}" rx="6" ry="4" fill="${main}"/>` : ''}`).join('')}<ellipse cx="80" cy="112" rx="10" ry="4" fill="${acc}" opacity=".6"/>`;
      break;
    case 'weed_dissected':
      body = `<rect width="160" height="120" fill="#eef4e6"/>${weedStem('#6f8f4a', (x, y, d, s) => `<g transform="translate(${x} ${y}) scale(${d * s} ${s})">${[0, 1, 2, 3, 4].map((k) => `<path d="M0 0 L${10 + k * 7} ${-k * 3}" stroke="${main}" stroke-width="2"/><path d="M${8 + k * 7} ${-k * 3} l3 -6 l3 5 l3 -6 l3 6" stroke="${main}" stroke-width="2" fill="none"/>`).join('')}</g>`, `<path d="M80 18 l-4 -8 M80 18 l4 -8 M80 14 l0 -8" stroke="${acc}" stroke-width="3"/>`)}`;
      break;
    case 'weed_spiny':
      body = `<rect width="160" height="120" fill="#eef4e6"/>${weedStem('#5d8a3c', (x, y, d, s) => `<g transform="translate(${x} ${y}) scale(${d * s} ${s})"><path d="M0 0 L8 -6 L12 -2 L18 -10 L22 -4 L30 -12 L34 -6 L44 -12 L40 -2 L30 2 L18 2 Z" fill="${main}" stroke="#3d6b2a"/>${[8, 18, 30, 44].map((px) => `<path d="M${px} ${px === 44 ? -12 : px === 30 ? -12 : px === 18 ? -10 : -6} l2 -4" stroke="#e9e3b0" stroke-width="1"/>`).join('')}</g>`, `<circle cx="80" cy="14" r="7" fill="${acc}"/><circle cx="70" cy="20" r="5" fill="${acc}"/><circle cx="90" cy="20" r="5" fill="${acc}"/>`)}`;
      break;
    case 'weed_rhombic':
      body = `<rect width="160" height="120" fill="#eef4e6"/>${weedStem('#7a9a5a', (x, y, d, s) => `<g transform="translate(${x} ${y}) scale(${d * s} ${s})"><path d="M0 0 L14 -12 L30 -8 L36 2 L22 8 Z" fill="${main}" stroke="#4d6b3a"/>${[[12, -6], [20, -3], [27, -2], [16, 1]].map(([px, py]) => `<circle cx="${px}" cy="${py}" r="1.6" fill="${acc}"/>`).join('')}</g>`, `<circle cx="80" cy="14" r="5" fill="${acc}"/><circle cx="76" cy="20" r="4" fill="${acc}"/><circle cx="84" cy="20" r="4" fill="${acc}"/>`)}`;
      break;
    case 'weed_oval':
      body = `<rect width="160" height="120" fill="#eef4e6"/><path d="M80 112 L80 120" stroke="${acc}" stroke-width="5"/>${weedStem('#8a9a5a', (x, y, d, s) => `<g transform="translate(${x} ${y}) scale(${d * s} ${s})"><ellipse cx="18" cy="-4" rx="18" ry="9" fill="${main}" stroke="#4d6b3a"/><path d="M0 0 L34 -6" stroke="#4d6b3a" stroke-width=".8"/></g>`, `<rect x="74" y="6" width="12" height="22" rx="5" fill="#6f9a45"/>`)}<path d="M80 112 q -6 4 -2 8 M80 112 q 6 4 2 8" stroke="${acc}" stroke-width="3" fill="none"/>`;
      break;
    case 'grass_rhizome':
      body = `<rect width="160" height="120" fill="#eef4e6"/><rect y="88" width="160" height="32" fill="#c9b48e"/><path d="M8 100 C 40 96, 70 104, 152 98" stroke="${acc}" stroke-width="4" fill="none"/>${[30, 80, 130].map((x) => `<path d="M${x} 100 L${x} 88" stroke="${acc}" stroke-width="2"/>${[-1, 0, 1].map((d) => `<path d="M${x} 88 Q ${x + d * 10} 60 ${x + d * 18} ${30 + Math.abs(d) * 14}" stroke="${main}" stroke-width="3" fill="none"/>`).join('')}`).join('')}`;
      break;
    case 'grass_panicle':
      body = `<rect width="160" height="120" fill="#eef4e6"/>${[-1, 0, 1].map((d) => `<path d="M80 116 Q ${80 + d * 14} 80 ${80 + d * 30} ${60 + Math.abs(d) * 10}" stroke="#6f9a45" stroke-width="3" fill="none"/>`).join('')}<path d="M80 116 L80 40" stroke="#6f9a45" stroke-width="2.5"/><rect x="73" y="10" width="14" height="34" rx="7" fill="${main}"/>${Array.from({ length: 16 }, (_, i) => `<path d="M${i % 2 ? 87 : 73} ${12 + i * 2} l${i % 2 ? 8 : -8} -3" stroke="${acc}" stroke-width="1"/>`).join('')}`;
      break;
    default:
      body = `<rect width="160" height="120" fill="#eef3e6"/><circle cx="80" cy="60" r="30" fill="${main}"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 120" role="img" aria-label="${label.replace(/[<>&"]/g, '')}">${body}</svg>`;
}

export function illustrationDataUri(ill: Illustration | null, label?: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(illustrationSvg(ill, label))}`;
}
