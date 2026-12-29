"""Read only focus, input visibility and power state. No text or phone screenshot."""
import subprocess as sp,re,time,sys,json
from pathlib import Path
r=Path('runs')/sys.argv[1]
s=json.loads((r/'session.json').read_text())['serial']
def shell(command):
    return sp.check_output(['.tools/platform-tools/adb','-s',s,'shell',command],text=True,timeout=16)
def parse(pattern,text):
    m=re.search(pattern,text)
    return m[1] if m else None
def observe():
    status=shell('dumpsys window |grep -E "mTopFocusedDisplayId=|Display: mDisplayId=|mCurrentFocus="; dumpsys input_method |grep -E "mInputShown=|mImeWindowVis="; dumpsys window policy |grep -E "showing=|inputRestricted="; dumpsys power | grep -E "mWakefulness="; dumpsys display |grep mBaseDisplayInfo=')
    st={'at':time.time()}
    for k in ('mTopFocusedDisplayId','mInputShown','mImeWindowVis','showing','inputRestricted','mWakefulness'):
        st[k]=parse(r'\b'+k+r'=(\w+)',status)
    for d,sub in re.findall(r'Display: mDisplayId=(\d+)\b(.*?)(?=Display: mDisplayId=|\Z)',status,re.S):
        focus=parse(r'mCurrentFocus=(.+)',sub)
        st['focus'+d]=('none' if not focus or focus=='null' else 'game' if 'com.tencent.mm.plugin.appbrand.ui.AppBrandUI' in focus else 'wechat' if 'com.tencent.mm/' in focus else 'other')
    for line in status.splitlines():
        if 'mBaseDisplayInfo=' in line:
            d=parse(r'displayId (\d+)',line)
            if d is not None:st['power'+d]=parse(r'\bstate (\w+)',line)
    p=r/'latest.jpg' 
    if p.exists():st['age']=round(time.time()-p.stat().st_mtime,2)
    with (r/'observe.jsonl').open('a') as f:print(json.dumps(st),file=f)
    print(st,flush=True)
for i in range(int(sys.argv[2]) if len(sys.argv)>2 else 1):
    if (r/'ended').exists():break
    if i:time.sleep(float(sys.argv[3]))
    try:observe()
    except (sp.SubprocessError,OSError):
        print('No status at',time.time(),flush=True)
