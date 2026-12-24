#!/usr/bin/env python3
"""Render a collected history audit as an offline, self-contained report."""
import hashlib
import json
import os
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = Path(sys.argv[1]).expanduser().resolve() if len(sys.argv) > 1 else None


def load(name):
    return json.loads((ROOT / name).read_text())


def inline_icons(source):
    # Inline paths avoid missing glyphs and platform-specific emoji in the UI.
    paths = {
        '↗': '<path d="M3 11 11 3M3 3h8v8"/>',
        '→': '<path d="M2 7h10M8 3l4 4-4 4"/>',
        '←': '<path d="M12 7H2m4-4L2 7l4 4"/>',
        '↓': '<path d="M7 2v10M3 8l4 4 4-4"/>',
        '↳': '<path d="M3 2v7h9M8 5l4 4-4 4"/>',
        '↻': '<path d="M11.5 5A5 5 0 1 0 12 9M11.5 1.5V5H8"/>',
        '≋': '<path d="M1 4c2-3 4 3 6 0s4 3 6 0M1 9c2-3 4 3 6 0s4 3 6 0"/>',
        '⌘': '<rect x="2" y="2" width="10" height="10"/><path d="M5 2v10M9 2v10M2 5h10M2 9h10"/>',
        '⌕': '<circle cx="6" cy="6" r="4"/><path d="m9 9 4 4"/>',
        '✓': '<path d="m2 7 3 3 7-7"/>',
        '◐': '<circle cx="7" cy="7" r="5"/><path d="M7 2a5 5 0 0 0 0 10Z" fill="currentColor" stroke="none"/>',
    }
    for glyph, path in paths.items():
        svg = '<svg class="glyph" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + path + '</svg>'
        source = source.replace(glyph, svg)
    return source


def main():
    if ROOT is None:
        raise ValueError('Pass the private audit output directory')
    report = load('report.json')
    bundle = load('history-input.json')
    cases = {c['id']: c for c in bundle['conversations']}
    evidence = {}
    sessions = []
    for s in report['sessions']:
        c = cases[s['id']]
        first = next((e['text'] for e in c['events'] if e['role'] == 'user' and not e.get('withheld')), '')
        first = re.sub(r'\[([^\]]+)\]\([^)]*\)', r'\1', first)
        first = re.sub(r'\s+', ' ', first).strip().strip('#*` ')
        sessions.append({**s, 'title': first[:170] or 'Privacy-withheld conversation',
                         'startedAt': c['events'][0]['timestamp'],
                         'endedAt': c['events'][-1]['timestamp'], 'messageCount': len(c['events'])})
        for result in s['results']:
            for score in result['criteria'].values():
                for ref in score['evidence']:
                    part, event_id = ref.rsplit(':', 1)
                    case_id = re.sub(r'-p\d+$', '', part)
                    original, *fragment = event_id.split('.')
                    event = next(e for e in cases[case_id]['events'] if e['id'] == original)
                    if event.get('withheld'):
                        raise ValueError('A cited event is privacy-withheld')
                    text = event['text']
                    if fragment:
                        i = int(fragment[0]) - 1
                        text = text[i * 6000:(i + 1) * 6000]
                    evidence[ref] = {'role': event['role'], 'timestamp': event['timestamp'], 'text': text,
                                     'sessionId': case_id, 'reference': ref}
    data = {k: v for k, v in report.items() if k != 'sessions'}
    data['sessions'] = sessions
    data['evidence'] = evidence
    data['verification'] = report['verification']
    data['skillCatalog'] = [{k: s[k] for k in ['id', 'name', 'global', 'projects']} for s in bundle['skills']]
    payload = json.dumps(data, ensure_ascii=False, separators=(',', ':'))
    # Historical text is inert JSON. Never let a past message close its script tag.
    payload = payload.replace('&', '\\u0026').replace('<', '\\u003c').replace('>', '\\u003e')
    payload = payload.replace('\u2028', '\\u2028').replace('\u2029', '\\u2029')
    page = inline_icons((HERE / 'shell.html').read_text())
    page = page.replace('__STYLE__', (HERE / 'style.css').read_text())
    page = page.replace('__DATA__', payload).replace('__SCRIPT__', inline_icons((HERE / 'app.js').read_text()))
    temporary = ROOT / 'report.html.tmp'
    temporary.write_text(page)
    temporary.chmod(0o600)
    os.replace(temporary, ROOT / 'report.html')
    manifest = {'renderer': 'history-report-v1', 'evidenceEntries': len(evidence),
                'conversations': len(sessions), 'externalDependencies': 0,
                'reportSha256': hashlib.sha256(page.encode()).hexdigest(),
                'reportDataSha256': hashlib.sha256((ROOT / 'report.json').read_bytes()).hexdigest()}
    out = ROOT / 'presentation.json'
    out.write_text(json.dumps(manifest, indent=2) + '\n')
    out.chmod(0o600)
    print(json.dumps(manifest))


if __name__ == '__main__':
    main()
