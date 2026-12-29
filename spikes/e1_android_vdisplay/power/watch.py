import time,subprocess,sys,json
from pathlib import Path
base=Path(__file__).resolve().parent.parent
start=time.time()
names=sys.argv[1:]
focus=base/'runs'/names[0]
first=None
while time.time()-start<410 and not (focus/'ended').exists():
    try:
        subprocess.run([sys.executable,'power/stats.py',*names],cwd=base,check=True,stdout=subprocess.DEVNULL,timeout=36)
        data=json.loads((focus/'states.jsonl').read_text().splitlines()[-1])
        if data['locked']=='true' and data['main'] in ['OFF','DOZE','DOZE_SUSPEND']:
            if first is None:first=data['at']
            if data['at']-first>=180:
                print('Lock interval:',data['at']-first,flush=True)
                break
        else:first=None
    except (subprocess.SubprocessError,ValueError,FileNotFoundError):print('gap',time.time(),flush=True)
    time.sleep(5)
