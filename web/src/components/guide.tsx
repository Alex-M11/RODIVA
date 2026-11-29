// Спільне для визначника й ШІ-сканера: кешований довідник (працює офлайн), зображення запису
// (еталонне фото коледжу або схема), назви культур.
import { useApi } from '../lib/api.js';
import { illustrationDataUri, type GuideEntryPublic, type GuideKind } from '../../../shared/src/guide.js';
import type { IconName } from './icons.js';

export const GUIDE_URL = '/api/v1/guide';

export interface GuideData {
  items: GuideEntryPublic[];
  can_edit: boolean;
  can_review: boolean;
}

export function useGuide() {
  return useApi<GuideData>(GUIDE_URL);
}

const EXTRA_CROPS: Record<string, string> = { potato: 'Картопля' };

export function useCropNames(): (id: string) => string {
  const crops = useApi<{ crops: Array<{ id: string; name: string }> }>('/api/v1/reference/crops');
  return (id: string) => crops.data?.crops.find((c) => c.id === id)?.name ?? EXTRA_CROPS[id] ?? id;
}

export const kindIcon = (k: GuideKind | string | null | undefined): IconName => (k === 'pest' ? 'bug' : k === 'weed' ? 'leaf' : 'alert');

/** Еталонне фото коледжу, а якщо його немає — схематичний малюнок з позначкою «схема». */
export function GuideImage({ entry, size = 'md', photo = true }: { entry: Pick<GuideEntryPublic, 'name' | 'illustration' | 'photo_ids'>; size?: 'sm' | 'md' | 'lg'; photo?: boolean }) {
  const pid = photo ? entry.photo_ids?.[0] : undefined;
  return (
    <figure class={`guide-img ${size}`}>
      {pid ? <img src={`/api/v1/photos/${pid}`} alt={`Еталонне фото: ${entry.name}`} loading="lazy" /> : <img src={illustrationDataUri(entry.illustration, `Схема: ${entry.name}`)} alt={`Схематичний малюнок: ${entry.name}`} />}
      {!pid && size !== 'sm' && <figcaption>схема, не фото</figcaption>}
    </figure>
  );
}
