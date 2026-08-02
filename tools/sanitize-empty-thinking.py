#!/usr/bin/env python3
"""Repair Claude Code session transcripts poisoned by empty thinking blocks.

Symptom: every resume of the session dies in ~4s with
  API Error: 400 ... thinking: each thinking block must contain thinking
because the stored transcript contains assistant thinking blocks with an empty
`thinking` string. Strict upstream relays reject the replayed transcript, so the
topic freezes forever ("poison pill").

Usage:
  sanitize-empty-thinking.py --scan [--hours N]        # report only
  sanitize-empty-thinking.py --fix FILE [FILE ...]     # repair (makes .bak-*)
"""
import argparse
import glob
import json
import os
import shutil
import time

ROOT = '/root/.claude/projects'


def empty_thinking_count(path):
    n = 0
    try:
        with open(path, errors='ignore') as f:
            for line in f:
                if '"thinking"' not in line:
                    continue
                try:
                    o = json.loads(line)
                except Exception:
                    continue
                if o.get('type') != 'assistant':
                    continue
                c = (o.get('message') or {}).get('content')
                if not isinstance(c, list):
                    continue
                for b in c:
                    if isinstance(b, dict) and b.get('type') == 'thinking' \
                            and not (b.get('thinking') or '').strip():
                        n += 1
    except Exception:
        return 0
    return n


def fix(path):
    objs = []
    for line in open(path, errors='ignore'):
        line = line.strip()
        if not line:
            continue
        try:
            objs.append(json.loads(line))
        except Exception:
            return (path, 'unparsable line, skipped', 0, 0)
    removed, out, stripped = {}, [], 0
    for o in objs:
        msg = o.get('message') or {}
        c = msg.get('content')
        if o.get('type') == 'assistant' and isinstance(c, list):
            keep = [b for b in c if not (isinstance(b, dict) and b.get('type') == 'thinking'
                                         and not (b.get('thinking') or '').strip())]
            if len(keep) != len(c):
                stripped += len(c) - len(keep)
                if keep:
                    msg['content'] = keep
                else:
                    removed[o.get('uuid')] = o.get('parentUuid')
                    continue
        out.append(o)
    if not stripped:
        return (path, 'clean', 0, 0)

    def resolve(u):
        seen = set()
        while u in removed and u not in seen:
            seen.add(u)
            u = removed[u]
        return u

    relinked = 0
    for o in out:
        p = o.get('parentUuid')
        if p in removed:
            o['parentUuid'] = resolve(p)
            relinked += 1
    shutil.copy2(path, '%s.bak-%s' % (path, time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())))
    with open(path, 'w') as f:
        for o in out:
            f.write(json.dumps(o, ensure_ascii=False) + '\n')
    return (path, 'fixed', stripped, relinked)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--scan', action='store_true')
    ap.add_argument('--hours', type=float, default=24)
    ap.add_argument('--fix', nargs='*')
    a = ap.parse_args()
    if a.fix:
        for p in a.fix:
            print('%s -> %s (blocks=%d, relinked=%d)' % fix(p))
        return
    if not a.scan:
        ap.print_help()
        return
    now = time.time()
    hits = []
    for p in glob.glob(os.path.join(ROOT, '*', '*.jsonl')):
        try:
            if now - os.path.getmtime(p) > a.hours * 3600:
                continue
        except Exception:
            continue
        n = empty_thinking_count(p)
        if n:
            hits.append((n, p))
    hits.sort(reverse=True)
    print('poisoned sessions in last %.0fh: %d' % (a.hours, len(hits)))
    for n, p in hits[:40]:
        print('  %4d  %s' % (n, p))


if __name__ == '__main__':
    main()
