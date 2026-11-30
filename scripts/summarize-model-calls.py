"""Read stored model-call intervals and token coverage for one or more InkOS episodes."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
import json
from pathlib import Path
import sqlite3

FIELDS = ('inputIncludingCache', 'uncachedInput', 'cacheRead', 'cacheWrite', 'output')


def counter_summary(samples):
    result = {}
    for field in FIELDS:
        counts = [sample[field] for sample in samples if field in sample]
        result[field] = {'reportedSum': sum(counts) if counts else None,
                         'reportedSamples': len(counts), 'missingSamples': len(samples) - len(counts)}
    return result


def pi_counts(raw):
    if not raw:
        return {}
    usage = json.loads(raw)
    names = {'input': 'uncachedInput', 'cacheRead': 'cacheRead', 'cacheWrite': 'cacheWrite', 'output': 'output'}
    counts = {dest: usage[src] for src, dest in names.items() if isinstance(usage.get(src), int) and usage[src] >= 0}
    # A synthesized all-zero SDK usage value cannot establish provider billing.
    if not any(counts.values()):
        return {}
    if {'uncachedInput','cacheRead','cacheWrite'} <= counts.keys():
        counts['inputIncludingCache'] = counts['uncachedInput'] + counts['cacheRead'] + counts['cacheWrite']
    return counts


def as_ms(timestamp):
    return round(datetime.fromisoformat(timestamp.replace('Z', '+00:00')).timestamp() * 1000)


def interval_union(intervals):
    union = []
    for start, end in sorted(intervals):
        if end < start:
            raise ValueError('model completion predates its start')
        if union and start <= union[-1][1]:
            union[-1][1] = max(union[-1][1], end)
        else:
            union.append([start, end])
    return sum(end - start for start, end in union)


def summarize(db, episode):
    row = db.execute('select status from creative_episodes where episode_id=?', (episode,)).fetchone()
    if row is None:
        raise ValueError('unknown episode: ' + episode)
    records = db.execute("""
        select type,timestamp,coalesce(json_extract(payload_json,'$.modelCallId'),json_extract(payload_json,'$.trace.modelCallId')),
               json_extract(payload_json,'$.model'),json_extract(payload_json,'$.modality'),json_extract(payload_json,'$.transport'),
               json_extract(payload_json,'$.clientAttempt'),json_extract(payload_json,'$.status'),
               json_extract(payload_json,'$.reportedUsage'),json_extract(payload_json,'$.response.usage'),
               json_extract(payload_json,'$.httpStatus'),json_extract(payload_json,'$.responseStatus'),json_extract(payload_json,'$.code')
          from creative_episode_events
         where episode_id=? and type in ('model-call-started','model-call-completed','model-attempt-started',
             'model-attempt-completed','text-model-request-prepared','model-request-format-retry')
         order by seq""", (episode,))
    starts, ends, attempt_ends = {}, {}, {}
    attempts, prepared, formats = defaultdict(set), Counter(), Counter()
    unlinked = Counter()
    for kind, time, ident, model, modality, transport, attempt, status, raw, pi, http, response_status, code in records:
        if ident is None:
            unlinked[kind] += 1
            continue
        if kind == 'model-call-started':
            starts[ident] = (time, model, modality, transport)
        elif kind == 'model-call-completed':
            ends[ident] = (time, status, pi)
        elif kind == 'model-attempt-started':
            attempts[ident].add(attempt)
        elif kind == 'model-attempt-completed':
            attempt_ends[(ident, attempt)] = {'usage': json.loads(raw), 'status': status, 'code': code,
                                              'httpError': http, 'httpResponseStatus': response_status}
        elif kind == 'text-model-request-prepared':
            prepared[ident] += 1
        else:
            formats[ident] += 1

    intervals, samples, models, failures = [], [], Counter(), Counter()
    text_calls = 0
    for ident, (start, model, modality, transport) in starts.items():
        models[model] += 1
        end = ends.get(ident)
        if end:
            intervals.append((as_ms(start), as_ms(end[0])))
        if modality == 'image':
            continue
        text_calls += 1
        if transport == 'text-completion':
            for attempt in attempts[ident]:
                observation = attempt_ends.get((ident, attempt))
                samples.append(observation['usage'] if observation else {})
                if observation and observation['status'] == 'error':
                    failures[observation['code']] += 1
        else:
            samples.append(pi_counts(end[2]) if end else {})
    return {'episode': episode, 'episodeStatus': row[0], 'observedModelCallsByModel': models, 'observedTextModelCalls': text_calls,
            'unlinkedEvents': unlinked, 'callsMissingCompletion': len(starts.keys()-ends.keys()),
            'observedModelWallMs': interval_union(intervals), 'observedDirectClientAttempts': sum(map(len, attempts.values())),
            'directAttemptsMissingCompletion': sum((ident,n) not in attempt_ends for ident,ns in attempts.items() for n in ns),
            'preparedDirectPayloads': sum(prepared.values()), 'requestFormatRetries': sum(formats.values()),
            'failedDirectAttempts': failures, 'reportedTokenCounts': counter_summary(samples)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--immutable',action='store_true',help='The supplied file is a closed immutable database snapshot.')
    parser.add_argument('database', type=Path)
    parser.add_argument('episodes', nargs='+')
    args = parser.parse_args()
    database = args.database.resolve(strict=True)
    uri=database.as_uri()+('?mode=ro&immutable=1' if args.immutable else '?mode=ro')
    with sqlite3.connect(uri, uri=True) as connection:
        print(json.dumps([summarize(connection,eid) for eid in args.episodes],ensure_ascii=False,indent=2))
