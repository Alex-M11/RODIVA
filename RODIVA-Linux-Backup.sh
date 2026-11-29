#!/usr/bin/env bash
# RODIVA: зашифрована резервна копія (база, фото, налаштування). Спершу закрийте вікно RODIVA.
cd "$(dirname "$0")" || exit 1
. scripts/ensure-node.sh
rodiva_ensure_node || exit 1
exec node scripts/backup.mjs create
