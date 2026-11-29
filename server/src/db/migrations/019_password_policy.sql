-- RODIVA · 019 · Обов’язкова зміна стандартного пароля головного адміністратора.
-- Пароль Pole-2026-ADMIN опубліковано в інструкції, тож у робочій установці RODIVA не пускає далі сторінки
-- зміни пароля, доки його не змінять. (Пароль, який адміністратор видав користувачу, змінювати не обов’язково —
-- для нього лише password_is_default і нагадування.)
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_must_change boolean NOT NULL DEFAULT false;
UPDATE users SET password_must_change = true
 WHERE role = 'admin' AND password_is_default AND lower(email) = 'admin@rodiva.local'
   AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'demo.seeded' AND value = 'true');
