"""Only move a user-prepared, single visible AppBrand task. Never launch WeChat or send input."""
import os
from pathlib import Path
os.environ['ADB']=str(Path(__file__).resolve().parent/'.tools/platform-tools/adb')
from probe import *

r,m=session(sys.argv[1])
require(not (r/'ended').exists() and not (r/'stop').exists() and m['package']=='com.tencent.mm','No live WeChat run')
require(select()==m['serial'],'Check device')
s=m['serial']
matches=re.findall(r'New display: 720x1280/320 \(id=(\d+)\)',(r/'scrcpy.log').read_text())
require(len(matches)==1 and int(matches[0])>0,'No new virtual display')
d=int(matches[0])
require(any(f'mBaseDisplayInfo=DisplayInfo{{"{r.name}", displayId {d},' in line and 'state ON' in line for line in shell(s,'dumpsys','display').splitlines()),'Check display identity and power')
stack=shell(s,'am','stack','list')
targets=re.findall(r'(?m)^RootTask id=(\d+) .*displayId=0 .*\n(?: +configuration=.*\n)? +taskId=\1: com\.tencent\.mm/com\.tencent\.mm\.plugin\.appbrand\.ui\.AppBrandUI[0-9]* .*visible=true topActivity=ComponentInfo\{com\.tencent\.mm/com\.tencent\.mm\.plugin\.appbrand\.ui\.AppBrandUI[0-9]*\}',stack)
require(len(targets)==1 and not re.search(rf'(?m)^RootTask .* displayId={d} ',stack),'Expected one visible AppBrand task and one empty target')
t=int(targets[0])
print('Visible mini program task',t,'→ display',d)
require(sys.argv[2:]==['--confirmed-game',str(t)],'Check the game on your phone before specifying --confirmed-game TASK')
require(not (r/'ended').exists() and not (r/'stop').exists(),'No live session')
shell(s,'am','display','move-stack',str(t),str(d))
m['game_task']=t
(r/'session.json').write_text(json.dumps(m))
log(r,event='move_request',task=t,display=d)
time.sleep(1.5)
if 'mode' in m:
    (r/'shot').touch()
    time.sleep(.85)
print('Checked:',guard(r,m))
