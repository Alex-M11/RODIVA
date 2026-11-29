// Фото: локальне стиснення й перепакування в JPEG (метадані EXIF/GPS не переносяться — ТЗ §14.2, §19.1)
// і геолокація лише з явного дозволу з поясненням навіщо (ТЗ §28.1).

export const MAX_SIDE = 1600;
export const JPEG_QUALITY = 0.82;
export const MAX_INPUT_BYTES = 25 * 1024 * 1024;

export async function compressImage(file: File | Blob): Promise<Blob> {
  if (file.size > MAX_INPUT_BYTES) throw new Error('Файл завеликий (понад 25 МБ)');
  if (!/^image\/(jpeg|png|webp|heic|heif)$/i.test(file.type) && file.type !== '') throw new Error('Оберіть фото (JPEG, PNG, WebP)');
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions);
  } catch {
    throw new Error('Не вдалося відкрити фото — спробуйте інший файл');
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Браузер не підтримує обробку фото');
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  if (!blob) throw new Error('Не вдалося стиснути фото');
  return blob;
}

export interface QualityResult {
  ok: boolean;
  hints: string[];
  brightness: number;
  sharpness: number;
  /** частки насичених пікселів у 12 кошиках відтінку (для ШІ-сканера; ТЗ §30.2 «перевірка якості фото») */
  hue: number[];
  /** частка «рослинних» кольорів: зелень, жовтизна, бурі тони */
  plant_share: number;
  width: number;
  height: number;
}

/** Проста перевірка якості кадру (ТЗ §30.2): розмиття, темрява, «схоже, на фото немає рослини». */
export async function photoQuality(blob: Blob): Promise<QualityResult> {
  const bitmap = await createImageBitmap(blob);
  const size = 160;
  const scale = size / Math.max(bitmap.width, bitmap.height);
  const w = Math.max(8, Math.round(bitmap.width * scale));
  const h = Math.max(8, Math.round(bitmap.height * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const gray = new Float32Array(w * h);
  const hue = new Array(12).fill(0);
  let plant = 0;
  let sum = 0;
  for (let i = 0; i < w * h; i++) {
    const r = data[i * 4];
    const gr = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const g = 0.299 * r + 0.587 * gr + 0.114 * b;
    gray[i] = g;
    sum += g;
    const max = Math.max(r, gr, b);
    const min = Math.min(r, gr, b);
    const d = max - min;
    const sat = max ? d / max : 0;
    if (sat >= 0.2 && max >= 38) {
      let hh = max === r ? ((gr - b) / d) % 6 : max === gr ? (b - r) / d + 2 : (r - gr) / d + 4;
      hh *= 60;
      if (hh < 0) hh += 360;
      hue[Math.floor(hh / 30) % 12]++;
      if (hh >= 40 && hh <= 170) plant++;
    }
  }
  const brightness = sum / (w * h);
  let lapSum = 0;
  let lapSq = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = gray[i - 1] + gray[i + 1] + gray[i - w] + gray[i + w] - 4 * gray[i];
      lapSum += lap;
      lapSq += lap * lap;
      n++;
    }
  }
  const mean = lapSum / n;
  const sharpness = lapSq / n - mean * mean;
  const hints: string[] = [];
  if (brightness < 50) hints.push('Замало світла — підійдіть до світла або зніміть удень.');
  if (brightness > 225) hints.push('Кадр пересвічений — уникайте прямого сонця на об’єкті.');
  if (sharpness < 60) hints.push('Фото розмите — підійдіть ближче й торкніться екрана для фокусування.');
  const px = w * h;
  const plantShare = plant / px;
  if (plantShare < 0.05 && brightness >= 50) hints.push('Схоже, на фото немає рослини — наведіть камеру на листок, стебло чи комаху на рослині.');
  const bw = bitmap.width;
  const bh = bitmap.height;
  bitmap.close?.();
  return {
    ok: hints.length === 0, hints, brightness: Math.round(brightness), sharpness: Math.round(sharpness),
    hue: hue.map((x) => Math.round((x / px) * 1000) / 1000), plant_share: Math.round(plantShare * 100) / 100, width: bw, height: bh
  };
}

export interface GeoFix {
  lat: number;
  lon: number;
  accuracy: number;
}

export function getPosition(timeoutMs = 15000): Promise<GeoFix> {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new Error('Геолокація недоступна в цьому браузері'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: Math.round(p.coords.accuracy) }),
      (e) => reject(new Error(e.code === 1 ? 'Доступ до геолокації заборонено — дозвольте його в налаштуваннях браузера' : 'Не вдалося визначити місце — спробуйте на відкритій місцевості')),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 10_000 }
    );
  });
}
