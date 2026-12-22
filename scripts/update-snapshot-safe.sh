#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
TMP="${TMP:-/tmp/market-snapshot-$$.json}"
OUT="${OUT:-docs/market-data-snapshot.json}"

CURL_URL="${CURL_URL:-http://127.0.0.1:${MARKET_SNAPSHOT_PORT:-8899}/api/data}"
if ! curl -fsS --connect-timeout 5 --retry 1 --retry-delay 1 --retry-connrefused --max-time 25 "$CURL_URL" > "$TMP"; then
  code=$?
  [ "$code" -eq 0 ] && code=1
  echo "ERROR: fetch api failed (code=$code, url=$CURL_URL)"
  exit $code
fi
BYTES=$(wc -c < "$TMP" | tr -d ' ')
if [ "$BYTES" -lt 5000 ]; then
  echo "ERROR: snapshot too small ($BYTES), keep previous file"
  exit 11
fi

python3 - <<'PY' "$TMP" "$OUT"
import json,sys,time,os
from datetime import date, datetime
from zoneinfo import ZoneInfo
p=sys.argv[1]
out=sys.argv[2]
d=json.load(open(p))
try:
    prev = json.load(open(out)) if os.path.exists(out) else {}
except Exception as exc:
    print(f"WARN: previous snapshot unreadable ({exc}); ignoring previous snapshot")
    prev = {}
missing=[]

# allow carrying forward slowly-updated series (credit spread) from previous snapshot
if not d.get('creditSpread') and prev.get('creditSpread'):
    d['creditSpread'] = prev['creditSpread']
elif d.get('creditSpread') and prev.get('creditSpread'):
    for key in ('value', 'asOf', 'symbol', 'source', 'stale'):
        if d['creditSpread'].get(key) is None and prev['creditSpread'].get(key) is not None:
            d['creditSpread'][key] = prev['creditSpread'][key]

def req(path):
    cur=d
    for k in path:
        if not isinstance(cur,dict) or k not in cur:
            return None
        cur=cur[k]
    return cur

checks=[
 (('spy','currentPrice'),'spy'),
 (('qqq','currentPrice'),'qqq'),
 (('smh','currentPrice'),'smh'),
 (('vix','currentPrice'),'vix'),
 (('dxy','currentPrice'),'dxy'),
 (('tnx','currentPrice'),'tnx'),
 (('fearGreed','score'),'fearGreed'),
 (('creditSpread','value'),'creditSpread'),
 (('shiller','current'),'shiller'),
 (('breadth','value'),'breadth'),
 (('usdtwd','currentPrice'),'usdtwd'),
 (('copper','currentPrice'),'copper')
]
for path,name in checks:
    v=req(path)
    if v is None:
        missing.append(name)

shiller=d.get('shiller') or {}
required_shiller=('status','source','asOf','freshness','sourceStatus')
if any(k not in shiller for k in required_shiller):
    missing.append('shiller_metadata')
elif shiller.get('status') not in ('available','stale','unavailable'):
    missing.append('shiller_status')
elif shiller.get('status') == 'unavailable':
    if (shiller.get('current') is not None or shiller.get('asOf') is not None
            or shiller.get('source') is not None
            or shiller.get('sourceStatus') != 'failed'
            or shiller.get('history') not in (None, [])
            or 'dailyHistory' not in shiller
            or shiller.get('dailyHistory') != []
            or (shiller.get('freshness') or {}).get('isFresh') is not False):
        missing.append('shiller_unavailable_metadata_mismatch')
else:
    freshness=shiller.get('freshness') or {}
    if not shiller.get('source') or not shiller.get('asOf') or 'isFresh' not in freshness:
        missing.append('shiller_metadata_incomplete')
    else:
        try:
            as_of=date.fromisoformat(shiller['asOf'])
            if as_of > datetime.now(ZoneInfo('America/Los_Angeles')).date() or freshness.get('asOf') != shiller['asOf']:
                missing.append('shiller_invalid_asof')
        except (TypeError, ValueError):
            missing.append('shiller_invalid_asof')
    if shiller.get('sourceStatus') not in ('ok','stale','snapshot-cache'):
        missing.append('shiller_source_status')
    if freshness.get('isFresh') != (shiller.get('status') == 'available'):
        missing.append('shiller_freshness_mismatch')

ts=d.get('timestamp')
if not isinstance(ts,(int,float)):
    missing.append('timestamp')
else:
    age_hours=(time.time()*1000-ts)/1000/3600
    if age_hours>96:
        missing.append(f'stale_timestamp({age_hours:.1f}h)')

if missing:
    print('MISSING_OR_STALE:', ', '.join(missing))
    sys.exit(2)

open(p,'w').write(json.dumps(d,separators=(',',':')))
print('ok')
PY

cp "$TMP" "$OUT"
echo "snapshot updated: $BYTES bytes -> $OUT"
