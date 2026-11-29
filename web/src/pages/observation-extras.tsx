// Точки розширення сторінок спостережень (ШІ-сканер, коментарі агронома — модулі V2).
import type { FunctionComponent } from 'preact';

export interface ObservationExtraProps {
  fieldId: string;
  category: string;
  ext: Record<string, any>;
  setExt: (e: Record<string, any>) => void;
  setDescription: (s: string) => void;
}

export interface ObservationDetailExtraProps {
  observation: any;
  canReview: boolean;
  reload: () => void;
  me: any;
}

export const observationExtras: FunctionComponent<ObservationExtraProps>[] = [];
export const observationDetailExtras: FunctionComponent<ObservationDetailExtraProps>[] = [];

/** Після збереження нового спостереження (напр., відмітити точку огляду). Повертає адресу переходу або null. */
export const observationAfterSubmit: Array<(payload: Record<string, any>, query: URLSearchParams) => Promise<string | null>> = [];
