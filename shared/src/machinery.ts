// Техніка (ТЗ §5.9, §10.1): мотогодини, планове ТО ≠ виконане ТО, журнал несправностей,
// готовність машини. Стан виводиться з фактів, а не вводиться вручну.

export type MachineType = 'tractor' | 'seeder' | 'sprayer' | 'combine' | 'spreader' | 'cultivator' | 'truck' | 'other';
export const MACHINE_TYPES: Array<{ id: MachineType; title: string }> = [
  { id: 'tractor', title: 'Трактор' },
  { id: 'seeder', title: 'Сівалка' },
  { id: 'sprayer', title: 'Обприскувач' },
  { id: 'combine', title: 'Комбайн' },
  { id: 'spreader', title: 'Розкидач добрив' },
  { id: 'cultivator', title: 'Культиватор / ґрунтообробна' },
  { id: 'truck', title: 'Транспорт' },
  { id: 'other', title: 'Інше' }
];
export const machineTypeTitle = (t: string): string => MACHINE_TYPES.find((x) => x.id === t)?.title ?? t;

export type MachineStatus = 'ready' | 'maintenance_due' | 'broken' | 'retired';
export const MACHINE_STATUS_TEXT: Record<MachineStatus, string> = {
  ready: 'Готова',
  maintenance_due: 'Потрібне ТО',
  broken: 'Несправна',
  retired: 'Списана'
};

export type MachineEventKind = 'hours_reading' | 'service_done' | 'fault' | 'repair' | 'fuel' | 'retire' | 'return_to_service';
export const MACHINE_EVENT_TEXT: Record<MachineEventKind, string> = {
  hours_reading: 'Показник мотогодин',
  service_done: 'ТО виконано',
  fault: 'Несправність',
  repair: 'Ремонт / усунення',
  fuel: 'Заправка',
  retire: 'Списання',
  return_to_service: 'Повернення в експлуатацію'
};

export type PlanKind = 'service' | 'inspection' | 'seasonal_prep' | 'other';
export const PLAN_KIND_TEXT: Record<PlanKind, string> = {
  service: 'Планове ТО',
  inspection: 'Огляд / діагностика',
  seasonal_prep: 'Підготовка до сезону',
  other: 'Інше'
};

export interface MaintenancePlanLike {
  id: string;
  title: string;
  due_date: string | null;
  due_hours: number | null;
  status: 'planned' | 'done' | 'cancelled';
}

export type DueState = 'overdue' | 'soon' | 'ok';

/** Чи настав строк планового ТО: за датою або за мотогодинами — що раніше. */
export function serviceDue(plan: Pick<MaintenancePlanLike, 'due_date' | 'due_hours'>, hours: number, today: string, soonDays = 7, soonHours = 10): DueState {
  const byDate = plan.due_date
    ? plan.due_date < today ? 'overdue' : plan.due_date <= addDaysIso(today, soonDays) ? 'soon' : 'ok'
    : 'ok';
  const byHours = plan.due_hours !== null && plan.due_hours !== undefined
    ? hours >= plan.due_hours ? 'overdue' : hours >= plan.due_hours - soonHours ? 'soon' : 'ok'
    : 'ok';
  if (byDate === 'overdue' || byHours === 'overdue') return 'overdue';
  if (byDate === 'soon' || byHours === 'soon') return 'soon';
  return 'ok';
}

function addDaysIso(d: string, n: number): string {
  return new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}

export interface StatusInput {
  retired: boolean;
  hours: number;
  today: string;
  openFaults: Array<{ severity: 'minor' | 'blocking'; description: string }>;
  plans: MaintenancePlanLike[];
}

/** Стан машини з фактів: списана → несправна (блокуюча несправність) → потрібне ТО → готова. */
export function deriveMachineStatus(i: StatusInput): { status: MachineStatus; reasons: string[] } {
  if (i.retired) return { status: 'retired', reasons: ['Машину списано.'] };
  const blocking = i.openFaults.filter((f) => f.severity === 'blocking');
  if (blocking.length) return { status: 'broken', reasons: blocking.map((f) => `Несправність: ${f.description}`) };
  const reasons: string[] = [];
  const overdue = i.plans.filter((p) => p.status === 'planned' && serviceDue(p, i.hours, i.today) === 'overdue');
  for (const p of overdue) reasons.push(`Прострочено: ${p.title}${p.due_date ? ` (до ${p.due_date})` : ''}${p.due_hours !== null ? ` (до ${p.due_hours} мотогод)` : ''}`);
  const minor = i.openFaults.filter((f) => f.severity === 'minor');
  for (const f of minor) reasons.push(`Незначна несправність: ${f.description}`);
  if (overdue.length) return { status: 'maintenance_due', reasons };
  return { status: 'ready', reasons };
}

/** Найближче заплановане ТО (для картки й готовності плану посіву). */
export function nextPlannedService(plans: MaintenancePlanLike[], hours: number, today: string): MaintenancePlanLike | null {
  const open = plans.filter((p) => p.status === 'planned');
  const rank = { overdue: 0, soon: 1, ok: 2 } as const;
  return open.sort((a, b) => {
    const r = rank[serviceDue(a, hours, today)] - rank[serviceDue(b, hours, today)];
    if (r) return r;
    return (a.due_date ?? '9999') < (b.due_date ?? '9999') ? -1 : 1;
  })[0] ?? null;
}

/** Показник мотогодин має бути в межах сусідніх за часом показників (офлайн-записи приходять не по черзі). */
export function checkHoursReading(value: number, before: number | null, after: number | null): string | null {
  if (!Number.isFinite(value) || value < 0) return 'Мотогодини — невід’ємне число';
  if (before !== null && value + 0.05 < before) return `Показник менший за попередній зафіксований (${before} мотогод). Перевірте цифри на лічильнику.`;
  if (after !== null && value - 0.05 > after) return `Показник більший за пізніший зафіксований (${after} мотогод) — перевірте дату й час.`;
  if (before !== null && value - before > 2000) return 'Стрибок понад 2000 мотогодин від попереднього показника — ймовірна помилка введення.';
  return null;
}
