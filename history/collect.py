#!/usr/bin/env python3
"""Read-only Codex/Claude narrative collector. Python standard library only."""
import argparse
import calendar
import datetime as dt
import hashlib
import json
import os
import re
import stat
from pathlib import Path

UTC = dt.timezone.utc
MAX_LINE = 16 * 1024 * 1024
KEY = re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|ya29\.[A-Za-z0-9_.-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|glpat-[A-Za-z0-9_-]{16,})|\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}|https://hooks\.slack\.com/services/[A-Za-z0-9/]+')
SENSITIVE = re.compile(r'(?i)\b(password|passwd|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|private[-_ ]?key|authorization|bearer|session[-_ ]?cookie)\b')
ASSIGNMENT = re.compile(r'(?i)\b(?:[a-z0-9_-]*(?:token|secret|password|api[_-]?key)|cookie)["\']?\s*[=:]\s*["\']?[^\s"\']{8,}')
OPAQUE = re.compile(r'(?<![\w/])[A-Za-z0-9_+/=-]{80,}(?!\w)')


def timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
        return (parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)).astimezone(UTC)
    except ValueError:
        return None


def text_blocks(value):
    if isinstance(value, str):
        return value
    if not isinstance(value, list):
        return ''
    return '\n'.join(b['text'] for b in value if isinstance(b, dict)
                     and b.get('type') in ['text', 'input_text', 'output_text'] and isinstance(b.get('text'), str))


def sensitive(text):
    return bool(KEY.search(text) or SENSITIVE.search(text) or ASSIGNMENT.search(text) or any(
        not re.fullmatch(r'[a-fA-F0-9]+', x.group()) for x in OPAQUE.finditer(text)))


def instruction_path(path):
    resolved = path.resolve()
    if any(part in {'.secrets', '.ssh'} for part in resolved.parts) or resolved.name in {'auth.json', 'credentials.json'} or resolved.name.startswith('.env'):
        raise ValueError('Credential locations cannot be included as instruction snapshots')
    return resolved


def narrative(row, harness):
    if harness == 'codex':
        payload = row.get('payload', {})
        if not isinstance(payload, dict):
            return None
        if row.get('type') == 'response_item' and payload.get('type') == 'message':
            if payload.get('channel') == 'analysis' or payload.get('phase') == 'analysis':
                return None
            role, text, origin = payload.get('role'), text_blocks(payload.get('content')), 'message'
        elif row.get('type') == 'event_msg' and payload.get('type') in ['user_message', 'agent_message']:
            role = 'user' if payload['type'] == 'user_message' else 'assistant'
            text, origin = payload.get('message', ''), 'event'
        else:
            return None
    else:
        if row.get('isMeta') or row.get('isCompactSummary'):
            return None
        message = row.get('message', {})
        if not isinstance(message, dict) or row.get('type') not in ['user', 'assistant']:
            return None
        role, text, origin = message.get('role', row['type']), text_blocks(message.get('content')), 'message'
    when = timestamp(row.get('timestamp'))
    if role not in ['user', 'assistant'] or not isinstance(text, str) or not text.strip() or when is None:
        return None
    # Harness metadata is not an operator request. Preserve mixed task messages.
    if re.fullmatch(r'\s*<(environment_context|turn_aborted|local-command-stdout|local-command-stderr|local-command-caveat)>[\s\S]*</\1>\s*', text):
        return None
    return {'timestamp': when.isoformat(), 'role': role, 'text': text, 'origin': origin}


def private_json(path, value):
    data = json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n'
    temporary = path.with_suffix(path.suffix + '.tmp')
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'w') as stream:
        stream.write(data)
    os.replace(temporary, path)


def collect(args):
    os.umask(0o077)
    requested_out = Path(args.out).expanduser().absolute()
    if requested_out.is_symlink():
        raise ValueError('Output directory must not be a symlink')
    out = requested_out.resolve()
    for ancestor in [out, *out.parents]:
        if (ancestor / '.git').exists():
            raise ValueError('History output must be outside a Git worktree; choose a private state directory')
    if out.exists() and (out.is_symlink() or not out.is_dir() or any(out.iterdir())):
        raise ValueError('Use a new empty output directory; frozen history is never overwritten')
    out.mkdir(parents=True, exist_ok=True, mode=0o700)
    if out.stat().st_mode & 0o077:
        raise ValueError('Output directory must be owner-only (chmod 700)')
    until = timestamp(args.until) if args.until else dt.datetime.now(UTC)
    if until is None:
        raise ValueError('until must be a valid ISO date')
    if args.since:
        since = timestamp(args.since)
    elif args.days is not None:
        since = until - dt.timedelta(days=args.days)
    else:
        months = args.months if args.months is not None else 3
        year, month = divmod(until.year * 12 + until.month - 1 - months, 12)
        since = until.replace(year=year, month=month + 1, day=min(until.day, calendar.monthrange(year, month + 1)[1]))
    if since is None or until is None or since >= until:
        raise ValueError('Use valid ISO dates with since before until; the window is [since, until)')
    codex = Path(os.environ.get('CODEX_HOME', str(Path.home() / '.codex'))).expanduser()
    claude = Path(os.environ.get('CLAUDE_CONFIG_DIR', str(Path.home() / '.claude'))).expanduser()
    roots = []
    if not args.no_default_sources:
        roots += [('codex', codex / 'sessions'), ('codex', codex / 'archived_sessions'), ('claude', claude / 'projects')]
    roots += [('codex', Path(p).expanduser()) for p in args.codex_root]
    roots += [('claude', Path(p).expanduser()) for p in args.claude_root]
    explicit = {(h, str(Path(p).expanduser())) for h, items in [('codex', args.codex_root), ('claude', args.claude_root)] for p in items}
    sources, paths, records, errors, unstable = [], set(), {}, [], []
    duplicate_events = 0
    skipped_symlinks = []
    for harness, root in roots:
        available = root.is_dir()
        source = {'harness': harness, 'root': str(root.absolute()), 'available': available, 'files': 0}
        sources.append(source)
        if not available:
            if (harness, str(root)) in explicit:
                errors.append({'source': str(root), 'reason': 'Explicit source directory unavailable'})
            continue
        for path in sorted(root.rglob('*.jsonl')):
            canonical = str(path.resolve())
            if path.is_symlink():
                skipped_symlinks.append(str(path)); continue
            if canonical in paths:
                continue
            paths.add(canonical); source['files'] += 1
            identity, cwd, child, events = path.stem, '', 'subagents' in path.parts, []
            try:
                before = path.stat()
                with path.open('rb') as stream:
                    line_number = 0
                    while True:
                        line = stream.readline(MAX_LINE + 1)
                        if not line:
                            break
                        line_number += 1
                        if len(line) > MAX_LINE:
                            raise ValueError('JSONL line exceeds 16 MiB; no partial record was graded')
                        try:
                            row = json.loads(line)
                        except (ValueError, UnicodeError):
                            raise ValueError('Invalid JSONL at line ' + str(line_number))
                        if not isinstance(row, dict):
                            continue
                        if harness == 'codex' and row.get('type') == 'session_meta':
                            p = row.get('payload', {})
                            if isinstance(p, dict):
                                identity, cwd = str(p.get('id', identity)), str(p.get('cwd', cwd))
                                child = child or isinstance(p.get('source'), dict) and 'subagent' in p['source']
                        if harness == 'claude':
                            identity, cwd = str(row.get('sessionId', identity)), str(row.get('cwd', cwd))
                            child = child or bool(row.get('isSidechain'))
                        event = narrative(row, harness)
                        if event and since <= timestamp(event['timestamp']) < until:
                            # Codex emits both event_msg and response_item representations.
                            # Collapse only a matching pair of DIFFERENT representations.
                            match = next((e for e in reversed(events[-8:]) if e['role'] == event['role'] and e['text'] == event['text']
                                          and e['origin'] != event['origin'] and not e.get('paired') and abs((timestamp(e['timestamp']) - timestamp(event['timestamp'])).total_seconds()) < 5), None)
                            if match:
                                match['paired'] = True
                                duplicate_events += 1
                                continue
                            events.append(event)
                after = path.stat()
                if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                    unstable.append(str(path)); continue
                key = (harness, identity, path.stem if child else '')
                record = records.setdefault(key, {'harness': harness, 'kind': 'child' if child else 'parent', 'cwd': cwd, 'events': {}, 'paths': []})
                record['paths'].append(str(path))
                occurrences = {}
                for e in events:
                    e.pop('origin', None); e.pop('paired', None)
                    base_key = (e['timestamp'], e['role'], hashlib.sha256(e['text'].encode()).hexdigest())
                    occurrences[base_key] = occurrences.get(base_key, 0) + 1
                    fingerprint = (*base_key, occurrences[base_key])
                    if fingerprint in record['events']:
                        duplicate_events += 1
                    record['events'][fingerprint] = e
            except (OSError, ValueError) as error:
                errors.append({'source': str(path), 'reason': str(error)[:180]})
    conversations, index, projects = [], [], {}
    excluded = {'one_sided': 0, 'outside_window_or_no_narrative': 0}
    withheld = 0
    for key, record in sorted(records.items()):
        events = sorted(record['events'].values(), key=lambda e: e['timestamp'])
        if not events:
            excluded['outside_window_or_no_narrative'] += 1; continue
        if set(e['role'] for e in events) != {'user', 'assistant'}:
            excluded['one_sided'] += 1; continue
        identifier = record['harness'] + '-' + hashlib.sha256(json.dumps(key).encode()).hexdigest()[:16]
        project = projects.setdefault(record['cwd'], 'P' + str(len(projects) + 1).zfill(3))
        private = set()
        for i, e in enumerate(events):
            if sensitive(e['text']):
                private.update(range(max(0, i - 1), min(len(events), i + 2)))
        first_request = next(e['text'].strip() for e in events if e['role'] == 'user')
        cohort = 'validation-probe' if first_request in args.probe_request else record['kind']
        for i, e in enumerate(events):
            e['id'] = 'E' + str(i + 1).zfill(6)
            e['withheld'] = i in private
            if i in private:
                e['text'] = '[Privacy-withheld narrative and adjacent context]'; withheld += 1
        conversations.append({'id': identifier, 'harness': record['harness'], 'kind': record['kind'], 'cohort': cohort,
                              'project': project, 'events': events, 'view': 'Redacted user/assistant narrative; raw tool and code payloads excluded'})
        index.append({'id': identifier, 'sessionId': key[1], 'cwd': record['cwd'], 'project': project, 'sourcePaths': record['paths']})
    skill_roots = [Path(p).expanduser() for p in args.skills_dir]
    default_skill_roots = []
    if not args.no_default_skills:
        default_skill_roots = [Path.home() / '.agents/skills', codex / 'skills', claude / 'skills']
        skill_roots += default_skill_roots
    default_skill_paths = {str(p.resolve()) for p in default_skill_roots}
    skills, skill_paths, unavailable = [], set(), []
    for directory in skill_roots:
        if not directory.is_dir():
            unavailable.append(str(directory)); continue
        for path in sorted(directory.glob('*/SKILL.md')):
            resolved = str(path.resolve())
            if resolved in skill_paths or '/.system/' in resolved or '/plugins/cache/' in resolved:
                continue
            skill_paths.add(resolved)
            try:
                instruction_path(path)
                if path.stat().st_size > 65536:
                    raise ValueError('Skill exceeds 64 KiB')
                content = path.read_text()
                if KEY.search(content) or ASSIGNMENT.search(content):
                    raise ValueError('Possible credential in current instruction file')
                name = re.search(r'(?m)^name:\s*["\']?(.+?)["\']?\s*$', content)
                description = re.search(r'(?m)^description:\s*(.+)$', content)
                skills.append({'id': 'S' + str(len(skills) + 1).zfill(3), 'name': name.group(1) if name else path.parent.name,
                               'description': description.group(1)[:1000] if description else '', 'content': content,
                               'path': resolved, 'global': str(directory.resolve()) in default_skill_paths, 'projects': []})
            except (OSError, UnicodeError, ValueError) as error:
                unavailable.append({'path': str(path), 'reason': str(error)[:180]})
    guidance = []
    defaults = [] if args.no_default_skills else [codex / 'AGENTS.md', claude / 'CLAUDE.md']
    for path in [*defaults, *(Path(p).expanduser() for p in args.guidance)]:
        instruction_path(path)
        if path.is_file() and path.stat().st_size <= 65536:
            content = path.read_text()
            if not KEY.search(content) and not ASSIGNMENT.search(content):
                guidance.append({'path': str(path), 'content': content})
    inventory = {'collectedAt': dt.datetime.now(UTC).isoformat(), 'window': {'since': since.isoformat(), 'until': until.isoformat()}, 'sourceFiles': len(paths), 'sources': sources,
                 'uniqueRecords': len(records), 'duplicateFilesCollapsed': sum(max(0, len(r['paths']) - 1) for r in records.values()),
                 'duplicateEventsCollapsed': duplicate_events, 'sessions': len(conversations), 'messages': sum(len(c['events']) for c in conversations),
                 'withheldMessages': withheld, 'excluded': excluded, 'unstableSourceFiles': unstable, 'readErrors': errors,
                 'skills': len(skills), 'unavailableSkills': unavailable, 'sampling': 'none',
                 'skippedSymlinkFiles': skipped_symlinks, 'coverageComplete': not errors and not unstable and not skipped_symlinks,
                 'view': 'Complete retained narrative in [since, until), except explicit privacy withholding. Raw tool/code payloads excluded.'}
    private_json(out / 'history-input.json', {'schemaVersion': 1, 'inventory': inventory, 'conversations': conversations, 'skills': skills, 'guidance': guidance})
    private_json(out / 'source-index.json', index)
    print(json.dumps({'output': str(out), 'sessions': len(conversations), 'withheldMessages': withheld,
                      'coverageComplete': inventory['coverageComplete'], 'sourceFiles': len(paths)}))
    return 0 if inventory['coverageComplete'] else 2


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--out', required=True)
    window = p.add_mutually_exclusive_group(); window.add_argument('--since'); window.add_argument('--days', type=int); window.add_argument('--months', type=int)
    p.add_argument('--until'); p.add_argument('--codex-root', action='append', default=[]); p.add_argument('--claude-root', action='append', default=[])
    p.add_argument('--no-default-sources', action='store_true'); p.add_argument('--skills-dir', action='append', default=[])
    p.add_argument('--no-default-skills', action='store_true'); p.add_argument('--guidance', action='append', default=[])
    p.add_argument('--probe-request', action='append', default=[], help='Exact initial request classified as a separate validation cohort; no defaults')
    args = p.parse_args()
    if args.days is not None and not 1 <= args.days <= 3660 or args.months is not None and not 1 <= args.months <= 120:
        p.error('Use 1–3660 days or 1–120 months')
    try:
        return collect(args)
    except (OSError, ValueError) as error:
        print(json.dumps({'error': str(error)})); return 2


if __name__ == '__main__':
    raise SystemExit(main())
