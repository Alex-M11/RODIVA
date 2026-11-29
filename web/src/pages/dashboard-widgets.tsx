// Віджети головної сторінки, які додають модулі V2 (погода, навчальні завдання тощо).
import type { FunctionComponent } from 'preact';

export const dashboardWidgets: FunctionComponent[] = [];

export function registerDashboardWidget(w: FunctionComponent): void {
  if (!dashboardWidgets.includes(w)) dashboardWidgets.push(w);
}
