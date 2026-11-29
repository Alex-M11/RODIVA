#!/bin/bash
# RODIVA: запуск на macOS (двічі клацніть; перший раз — правою кнопкою → «Відкрити»). Node.js за потреби завантажиться сам.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
. scripts/ensure-node.sh
if ! rodiva_ensure_node; then
  read -r -n 1 -s -p "Натисніть будь-яку клавішу, щоб закрити вікно…"
  exit 1
fi
node scripts/launch.mjs
echo ""
read -r -n 1 -s -p "Натисніть будь-яку клавішу, щоб закрити вікно…"
