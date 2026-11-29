#!/usr/bin/env python3
"""Прибирає невикористані імпорти за звітом tsc --noUnusedLocals (інструмент розробника)."""
import re
import subprocess
import sys

project = sys.argv[1] if len(sys.argv) > 1 else 'tsconfig.web.json'
out = subprocess.run(['node', 'node_modules/typescript/bin/tsc', '-p', project, '--noEmit', '--noUnusedLocals'], capture_output=True, text=True).stdout
pat = re.compile(r"^(.+?)\((\d+),(\d+)\): error TS6133: '([^']+)' is declared but its value is never read\.")
fixes = {}
for line in out.splitlines():
    m = pat.match(line)
    if m:
        fixes.setdefault(m.group(1), []).append((int(m.group(2)), m.group(4)))
for path, items in fixes.items():
    lines = open(path, encoding='utf-8').read().split('\n')
    for ln, name in items:
        s = lines[ln - 1]
        if not s.lstrip().startswith('import'):
            print(f'пропущено (не імпорт): {path}:{ln} {name}')
            continue
        m = re.match(r'^(\s*import\s+(?:type\s+)?)\{([^}]*)\}(\s+from\s+.*)$', s)
        if not m:
            if re.match(rf'^\s*import\s+{re.escape(name)}\s+from', s):
                lines[ln - 1] = None
            continue
        names = [n.strip() for n in m.group(2).split(',') if n.strip()]
        names = [n for n in names if re.sub(r'^type\s+', '', n).split(' as ')[-1].strip() != name]
        lines[ln - 1] = None if not names else f"{m.group(1)}{{ {', '.join(names)} }}{m.group(3)}"
    open(path, 'w', encoding='utf-8').write('\n'.join(l for l in lines if l is not None))
    print(f'{path}: {len(items)}')
