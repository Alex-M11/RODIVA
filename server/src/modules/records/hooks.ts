// Точки розширення факту операції: модулі V2 (реєстр ЗЗР, склад, техніка) реєструють свої
// перевірки й побічні дії, не змішуючи логіку в одному файлі.
import type { Queryable } from '../../db/pool.js';
import type { AuthUser, Ctx } from '../../http/core.js';
import type { FieldRow } from '../access.js';

export interface FactHookCtx {
  db: Queryable;
  user: AuthUser;
  input: { type: string; ext?: Record<string, unknown>; machinery_id?: string | null; area_ha?: number | null; [k: string]: unknown };
  cycle: any;
  field: FieldRow;
  params: Record<string, unknown>;
  ctx: Ctx | null;
  fact?: any;
  /** Факт, який виправляє цей запис (якщо є). */
  supersedes?: any;
}

export type FactHook = (h: FactHookCtx) => Promise<Record<string, unknown> | void>;

/** prepare — одразу після перевірки виправлення (до перевірки залишків Етапу 1): напр., сторно витрат
 *  попередньої версії факту, щоб залишок партії враховував повернення. */
export const factHooks: { prepare: FactHook[]; before: FactHook[]; after: FactHook[] } = { prepare: [], before: [], after: [] };

/** Злиття результатів хуків: params об'єднуються, решта ключів — поверх. */
export function mergeHookResult(into: Record<string, unknown>, r: Record<string, unknown> | void): void {
  if (!r) return;
  for (const [k, v] of Object.entries(r)) {
    if (k === 'params' && v && typeof v === 'object') into.params = { ...((into.params as object) ?? {}), ...(v as object) };
    else if (k === 'warnings' && Array.isArray(v)) into.warnings = [...((into.warnings as unknown[]) ?? []), ...v];
    else into[k] = v;
  }
}
