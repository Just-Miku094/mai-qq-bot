"""Read only anonymous JSON from isolated benchmark subprocesses."""
import json, math, subprocess, sys
from pathlib import Path
if not __debug__:
    raise RuntimeError("Assertions required")
root=Path(__file__).resolve().parent
app=Path(sys.argv[1]).resolve()
reverse='--reverse' in sys.argv
def metrics(xs):
    a=sorted(xs)
    return {'n':len(a),'p50':round(a[math.ceil(.5*len(a))-1],4),
            'p95':round(a[math.ceil(.95*len(a))-1],4),'max':round(a[-1],4)}
out={arm:{k:[] for k in ('cold','warm','long','rss')} for arm in ('base','veto')}
for i in range(16):
    arms=['base','veto']
    if bool(i%2)!=reverse:
        arms.reverse()
    for arm in arms:
        cmd=['node','--no-warnings',str(root/'bench.mjs'),str(app),arm]
        if reverse:cmd.append('--reverse')
        proc=subprocess.run(cmd,check=True,capture_output=True,text=True,timeout=60)
        d=json.loads(proc.stdout)
        for k,n in [('cold',1),('warm',48),('long',4)]:
            assert len(d[k])==n
            out[arm][k]+=d[k]
        out[arm]['rss'].append(d['peakMiB'])
print(json.dumps({arm:{k:metrics(x) for k,x in parts.items()} for arm,parts in out.items()}))
