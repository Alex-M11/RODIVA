// Підключення клієнтських модулів V2 (маршрути, вкладки поля, віджети, розширення форм).
import { registerFieldTab } from './pages/field-detail.js';
import { registerDashboardWidget } from './pages/dashboard-widgets.js';
import { WeatherFill, WeatherTab, WeatherWidget } from './pages/weather.js';
import { registerPublicRoute, registerRoute } from './routes.js';
import { SetupPage } from './pages/setup.js';
import { factExtras, factSections, factValidators, weatherProviders } from './pages/fact-form.js';
import { InventoryPage, LotPage, ProductPage, ReceiptPage } from './pages/inventory.js';
import { MachineFormPage, MachinePage, MachineryPage } from './pages/machinery.js';
import { FieldTraceTab, MachineHoursExtra, MaterialsExtra, machineHoursValidator } from './pages/inventory-ext.js';
import { RegistryPage, RegistryProtectionSection, protectionValidator } from './pages/protection.js';
import { channelControls, permissionHandlers } from './pages/notifications.js';
import { adminTabs } from './pages/admin.js';
import { logoutHooks } from './lib/session.js';
import { disablePush, enablePush } from './lib/push.js';
import { AssignmentPage, CoursePage, GroupLearningPanel, InspectionPage, LearningPage, LessonPage, NewInspectionPage, StudentWorkPage, inspectionAfterObservation } from './pages/learning.js';
import { groupExtras } from './pages/group-extras.js';
import { observationAfterSubmit, observationDetailExtras, observationExtras } from './pages/observation-extras.js';
import { GuideEntryPage, IdentifierPage } from './pages/identifier.js';
import { ScannerPage } from './pages/scanner.js';
import { GuideObjectExtra, ObservationAiBlock, ObservationComments } from './pages/ai-extras.js';
import { AdminDeliveriesTab, EmailControl, PushControl, TelegramControl, UnsubscribePage } from './pages/channels.js';
import { locationStore } from './lib/router.js';
import { STANDALONE } from './lib/standalone.js';
import { settingsExtras } from './pages/settings.js';
import { LocalDataCard } from './pages/local-data.js';
import { SatellitePage, SatelliteTab } from './pages/satellite.js';
import { MfaSettingsCard } from './pages/mfa.js';
import { ReferencePage } from './pages/reference.js';
import { BoundaryImportPage } from './pages/boundaries.js';

let done = false;

export function registerV2(): void {
  if (done) return;
  done = true;
  // Автономна версія (index.html без сервера): резервні копії та скидання даних браузера
  if (STANDALONE) settingsExtras.unshift(LocalDataCard);
  // Двофакторний вхід (TOTP) — для всіх, рекомендовано для персоналу (ТЗ §15.2)
  settingsExtras.push(MfaSettingsCard);
  // Редактор довідників з версіями (ТЗ §27.2)
  registerRoute({ path: '/reference', render: () => <ReferencePage />, roles: ['teacher', 'agronomist', 'admin'] });
  // Імпорт меж полів із GeoJSON / KML (ТЗ §11.2); реєструється після /fields/:id, тож має пріоритет
  registerRoute({ path: '/fields/import', render: () => <BoundaryImportPage /> });
  // Погода (ТЗ §5.11, §11.1)
  registerFieldTab({ id: 'weather', label: 'Погода', order: 55, component: WeatherTab });
  registerDashboardWidget(WeatherWidget);
  // Супутниковий моніторинг: NDVI поля, зони, підказки «потрібен огляд» (ТЗ §5.12, §11.3)
  registerFieldTab({ id: 'satellite', label: 'Супутник', order: 58, component: SatelliteTab });
  registerRoute({ path: '/satellite', render: () => <SatellitePage /> });
  weatherProviders.push(WeatherFill);
  // Канали сповіщень (ТЗ §31.3–31.4)
  channelControls.push(PushControl, TelegramControl, EmailControl);
  permissionHandlers.request = enablePush;
  logoutHooks.push(disablePush);
  registerPublicRoute({ path: '/unsubscribe', render: () => <UnsubscribePage />, alsoAuthed: true });
  registerPublicRoute({ path: '/setup', render: () => <SetupPage /> });
  adminTabs.push({ id: 'deliveries', label: 'Доставка сповіщень', component: AdminDeliveriesTab });
  // Склад і техніка (ТЗ §5.9–5.10, §10)
  registerRoute({ path: '/inventory', render: () => <InventoryPage /> });
  registerRoute({ path: '/inventory/receipt', render: () => <ReceiptPage /> });
  registerRoute({ path: '/inventory/products/:id', render: (p) => <ProductPage id={p.id} /> });
  registerRoute({ path: '/inventory/lots/:id', render: (p) => <LotPage id={p.id} /> });
  registerRoute({ path: '/machinery', render: () => <MachineryPage /> });
  // registerRoute додає на початок: конкретний шлях реєструється після шаблонного, щоб мати пріоритет
  registerRoute({ path: '/machinery/:id', render: (p) => <MachinePage id={p.id} /> });
  registerRoute({ path: '/machinery/new', render: () => <MachineFormPage /> });
  registerFieldTab({ id: 'trace', label: 'Простежуваність', order: 90, component: FieldTraceTab });
  factExtras.push(MaterialsExtra, MachineHoursExtra);
  factValidators.push(machineHoursValidator);
  // Захист рослин: препарат лише з довідника реєстру (ТЗ §9.1)
  registerRoute({ path: '/registry', render: () => <RegistryPage /> });
  factSections.protection = RegistryProtectionSection;
  factValidators.push(protectionValidator);
  // Навчальний центр, панель викладача, польові огляди (ТЗ §2, §5.7, §24)
  registerRoute({ path: '/learning', render: () => <LearningPage /> });
  registerRoute({ path: '/learning/courses/:id', render: (p) => <CoursePage id={p.id} key={p.id} /> });
  registerRoute({ path: '/learning/lessons/:id', render: (p) => <LessonPage id={p.id} key={p.id} /> });
  registerRoute({ path: '/learning/assignments/:id', render: (p) => <AssignmentPage id={p.id} key={p.id} /> });
  registerRoute({ path: '/learning/assignments/:id/students/:userId', render: (p) => <StudentWorkPage id={p.id} userId={p.userId} key={`${p.id}-${p.userId}`} />, roles: ['teacher', 'agronomist', 'manager', 'admin'] });
  registerRoute({ path: '/learning/inspections/:id', render: (p) => <InspectionPage id={p.id} key={p.id} /> });
  registerRoute({ path: '/learning/inspections/new', render: () => <NewInspectionPage />, roles: ['teacher', 'agronomist', 'manager', 'admin'] });
  groupExtras.push(GroupLearningPanel);
  observationAfterSubmit.push(inspectionAfterObservation);
  // ШІ-сканер (режим «підказка»), довідник-визначник, коментарі агронома (ТЗ §5.17, §30, §32.1)
  registerRoute({ path: '/scanner', render: () => <ScannerPage key={locationStore.get().search} /> });
  registerRoute({ path: '/identifier', render: () => <IdentifierPage /> });
  registerRoute({ path: '/identifier/:id', render: (p) => <GuideEntryPage id={p.id} key={p.id} /> });
  observationExtras.push(GuideObjectExtra);
  observationDetailExtras.push(ObservationAiBlock, ObservationComments);
}
