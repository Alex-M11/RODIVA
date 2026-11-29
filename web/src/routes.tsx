// Таблиця маршрутів клієнта. Модулі V2 додають свої маршрути через registerRoute.
import type { ComponentChildren } from 'preact';
import type { Profile } from './lib/session.js';
import { DashboardPage } from './pages/dashboard.js';
import { FieldsPage, FieldFormPage } from './pages/fields.js';
import { FieldDetailPage } from './pages/field-detail.js';
import { PlanFormPage } from './pages/cycle.js';
import { FactFormPage } from './pages/fact-form.js';
import { HarvestFormPage } from './pages/harvest-form.js';
import { ObservationDetailPage, ObservationNewPage, ReviewQueuePage } from './pages/observations.js';
import { NotificationsPage } from './pages/notifications.js';
import { CalculatorsPage, CalendarPage, MorePage, ReportsPage, SyncPage } from './pages/misc.js';
import { GroupDetailPage, GroupsPage } from './pages/groups.js';
import { AdminPage } from './pages/admin.js';
import { ConsultantPage } from './pages/consultant.js';
import { SettingsPage } from './pages/settings.js';
import { AccessibilityPage, PrivacyPage } from './pages/info.js';
import { LoginPage, RegisterPage, ResetPage } from './pages/auth.js';
import { ConnectPage } from './pages/connect.js';
import type { OperationType } from '../../shared/src/domain.js';
import { registerV2 } from './v2.js';
import { locationStore } from './lib/router.js';

export interface RouteDef {
  path: string;
  render: (params: Record<string, string>) => ComponentChildren;
  roles?: Profile['user']['role'][];
  alsoAuthed?: boolean;
}

const STAFF: Profile['user']['role'][] = ['teacher', 'agronomist', 'manager', 'admin'];

export const ROUTES: RouteDef[] = [
  { path: '/', render: () => <DashboardPage /> },
  { path: '/fields', render: () => <FieldsPage /> },
  { path: '/fields/new', render: () => <FieldFormPage /> },
  { path: '/fields/:id', render: (p) => <FieldDetailPage id={p.id} key={p.id} /> },
  { path: '/fields/:id/edit', render: (p) => <FieldFormPage id={p.id} key={p.id} /> },
  { path: '/cycles/:id/plan', render: (p) => <PlanFormPage cycleId={p.id} /> },
  { path: '/plans/:id/edit', render: (p) => <PlanFormPage planId={p.id} /> },
  { path: '/cycles/:id/fact/:type', render: (p) => <FactFormPage cycleId={p.id} type={p.type as OperationType} key={`${p.id}-${p.type}-${locationStore.get().search}`} /> },
  { path: '/cycles/:id/harvest', render: (p) => <HarvestFormPage cycleId={p.id} /> },
  { path: '/observations/new', render: () => <ObservationNewPage key={locationStore.get().search} /> },
  { path: '/observations/:id', render: (p) => <ObservationDetailPage id={p.id} key={p.id} /> },
  { path: '/review', render: () => <ReviewQueuePage />, roles: STAFF },
  { path: '/calendar', render: () => <CalendarPage /> },
  { path: '/notifications', render: () => <NotificationsPage /> },
  { path: '/calculators', render: () => <CalculatorsPage /> },
  { path: '/reports', render: () => <ReportsPage /> },
  { path: '/groups', render: () => <GroupsPage /> },
  { path: '/groups/:id', render: (p) => <GroupDetailPage id={p.id} key={p.id} />, roles: STAFF },
  { path: '/admin', render: () => <AdminPage />, roles: ['admin'] },
  { path: '/consultant', render: () => <ConsultantPage key={locationStore.get().search} /> },
  { path: '/settings', render: () => <SettingsPage /> },
  { path: '/sync', render: () => <SyncPage /> },
  { path: '/more', render: () => <MorePage /> }
];

export const PUBLIC_ROUTES: RouteDef[] = [
  { path: '/login', render: () => <LoginPage /> },
  { path: '/register', render: () => <RegisterPage /> },
  { path: '/reset', render: () => <ResetPage />, alsoAuthed: true },
  { path: '/accessibility', render: () => <AccessibilityPage />, alsoAuthed: true },
  { path: '/privacy', render: () => <PrivacyPage />, alsoAuthed: true },
  { path: '/connect', render: () => <ConnectPage />, alsoAuthed: true }
];

export function registerRoute(def: RouteDef): void {
  if (!ROUTES.some((r) => r.path === def.path)) ROUTES.unshift(def);
}

export function registerPublicRoute(def: RouteDef): void {
  if (!PUBLIC_ROUTES.some((r) => r.path === def.path)) PUBLIC_ROUTES.push(def);
}

registerV2();
