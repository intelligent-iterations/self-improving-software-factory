import { cpSync } from 'node:fs';
for (const folder of ['worker', 'rubrics', 'history', 'report']) cpSync(new URL('../' + folder, import.meta.url), new URL('../dist/' + folder, import.meta.url), { recursive: true });
