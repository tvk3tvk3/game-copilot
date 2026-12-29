import os,re,sys,json,time,subprocess as sp
from pathlib import Path
os.chdir(Path(__file__).resolve().parent.parent)
names=sys.argv[1:]
assert all(re.fullmatch(r'e1[0-9a-f]{12}',n) for n in names)
def get(serial,cmd):
 return sp.check_output(['.tools/platform-tools/adb','-s',serial,'shell',cmd],timeout=18,text=True)
def find(pattern,txt):
 m=re.search(pattern,txt)
 return m[1] if m else None
cache={}
for name in names:
 r=Path('runs')/name
 meta=json.loads((r/'session.json').read_text())
 serial=meta['serial']
 if serial not in cache:
  dump=get(serial,"dumpsys display |grep -E 'mBaseDisplayInfo=|DisplayDeviceInfo\\{|separate_timeouts:|Display Groups: size=|^  Group [0-9]+:|^    Display [0-9]+ \\[id='")
  focus=get(serial,"dumpsys window |grep -E 'mTopFocusedDisplayId=|mCurrentFocus=|Display: mDisplayId='; dumpsys window policy|grep -E 'showing=|inputRestricted='; dumpsys power |grep -E '^  mWakefulness=|^groupId: '")
  cache[serial]=(dump,focus)
 dump,focus=cache[serial]
 log=(r/'scrcpy.log').read_text(errors='replace')
 d=find(r'New display: .*?\(id=(\d+)\)',log)
 if not d:print(name,log[:1000]);continue
 base=next((x for x in dump.splitlines() if 'mBaseDisplayInfo=' in x and name in x),'')
 dev=next((x for x in dump.splitlines() if 'DisplayDeviceInfo{' in x and name in x),'')
 main=next((x for x in dump.splitlines() if 'mBaseDisplayInfo=' in x and 'displayId 0,' in x),'')
 result=dict(at=time.time(),run=name,display=d,group=find(r'displayGroupId (\d+)',base),groups=find(r'Display Groups: size=(\d+)',dump),main=find(r'\bstate (\w+)',main),state=find(r'\bstate (\w+)',base),flags=re.findall(r'FLAG_\w+',dev),top=find(r'mTopFocusedDisplayId=(\d+)',focus),locked=find(r'inputRestricted=(\w+)',focus),wake=find(r'mWakefulness=(\w+)',focus),pg=re.findall(r'groupId: (\d+)',focus),separate=find(r'separate_timeouts:\s+(\w+)',dump))
 ticks=[v for v in log.splitlines() if v.startswith('tick ')]
 if ticks:result['tick']=ticks[-1]
 with (r/'states.jsonl').open('a') as f:print(json.dumps(result),file=f)
 print(result)
