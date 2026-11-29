// Службові відомості для клієнта: версія API, ввімкнені можливості, підказка демо-входу.
import { config } from '../config.js';
import { Router } from '../http/core.js';
import { IPM_PRINCIPLES, IPM_SOURCES, PESTICIDE_PROHIBITION, SAFETY_DISCLAIMER } from '../../../shared/src/domain.js';

export const API_VERSION = 'v1';

export function registerMetaRoutes(r: Router): void {
  r.get('/api/v1/meta', () => ({
    api: API_VERSION,
    app: 'RODIVA',
    stage: 'V2 — веб-версія, повне доопрацювання',
    server_time: new Date().toISOString(),
    demo_hint: config.showDemoHint,
    features: {
      inclusiveweb: Boolean(config.inclusiveWebId),
      weather: config.weatherEnabled,
      push: Boolean(config.vapidPublicKey && config.vapidPrivateKey),
      email: Boolean(config.smtpUrl),
      telegram: Boolean(config.telegramBotToken) && config.telegramMode !== 'off',
      ai: config.aiProvider !== 'off',
      satellite: config.satelliteEnabled
    },
    disclaimers: { safety: SAFETY_DISCLAIMER, pesticides: PESTICIDE_PROHIBITION },
    ipm: { principles: IPM_PRINCIPLES, sources: IPM_SOURCES }
  }));
}
