"""Read-only application AX hit test. Scope limited to the game window's child tree."""
import json, time, re
import ApplicationServices as AX
import Quartz as Q
from AppKit import NSWorkspace, NSRunningApplication

def attr(element, name):
    err, value = AX.AXUIElementCopyAttributeValue(element, 'AX'+name, None)
    return value if not err else None

def pid_of(element):
    return AX.AXUIElementGetPid(element, None)[1]

def bounds(element):
    rect = attr(element, 'Frame')
    if rect:
        ok, box = AX.AXValueGetValue(rect, AX.kAXValueCGRectType, None)
        if ok:
            return [round(box.origin.x-x), round(box.origin.y-y), round(box.size.width), round(box.size.height)]

def describe(e):
    err, actions = AX.AXUIElementCopyActionNames(e, None)
    info = dict(role=attr(e,'Role'), rect=bounds(e), actions=list(actions) if not err else None)
    for field in ('Title','Description','Value','DOMIdentifier'):
        v=attr(e,field)
        if isinstance(v,str) and (v in {'游戏专属礼包','每日登录礼包','礼包中心','领取','已领取','福利','朋友','圈子','我在古代有座城','GameIndex','canvas','render_root','Q'} or (field=='DOMIdentifier' and re.fullmatch(r'[a-zA-Z_]{1,40}', v))):
            info[field]=v
    info['customCount']=len(attr(e,'CustomActions') or [])
    return info

def window():
    wins=Q.CGWindowListCopyWindowInfo(Q.kCGWindowListOptionOnScreenOnly,0)
    for i,w in enumerate(wins):
        if '我在古代有座城' not in (w.get('kCGWindowName') or '') or w['kCGWindowLayer']!=0: continue
        pid=w['kCGWindowOwnerPID']
        if NSRunningApplication.runningApplicationWithProcessIdentifier_(pid).bundleIdentifier()!='com.tencent.xinWeChat':continue
        r=w['kCGWindowBounds']
        def covers(b):
            return all(b[k]<=r[k] and b[k]+b[s]>=r[k]+r[s] for k,s in [('X','Width'),('Y','Height')])
        return dict(pid=pid,wid=w['kCGWindowNumber'],rect=list(map(int,[r['X'],r['Y'],r['Width'],r['Height']])),front=NSWorkspace.sharedWorkspace().frontmostApplication().processIdentifier(),cover_bounds=any(v['kCGWindowLayer']==0 and v['kCGWindowOwnerPID']!=pid and covers(v['kCGWindowBounds']) for v in wins[:i]))
    raise SystemExit('No visible game window')

start=window()
x,y,width,height=start['rect']
app=AX.AXUIElementCreateApplication(start['pid'])
def hit(rx,ry):
    err,e=AX.AXUIElementCopyElementAtPosition(app,x+rx,y+ry,None)
    if err:raise SystemExit('AX hit error '+str(err))
    return e

def tree(e,depth=0):
    if len(nodes)>=600 or depth>48:raise SystemExit('Tree limit')
    nodes.append(dict(depth=depth,**describe(e)))
    for child in attr(e,'Children') or []:tree(child,depth+1)

points={'mapping':(width-72,height-40),'dialogue':(width-37,height-40),'center':(width-191,height//2),'sidebar':(23,22),'more':(width-142,22)}
for attempt in range(4):
    el=hit(*points['mapping'])
    remote=pid_of(el)
    if NSRunningApplication.runningApplicationWithProcessIdentifier_(remote).bundleIdentifier()!='com.tencent.flue.WeChatAppEx':raise SystemExit('No AppEx hit')
    root=el
    for _ in range(25):
        parent=attr(root,'Parent')
        if not parent or pid_of(parent)!=remote or attr(parent,'Role') in ['AXApplication','AXWindow']:break
        root=parent
    nodes=[]
    tree(root)
    if any(n['role']=='AXWebArea' for n in nodes):break
    time.sleep(.7)

# Positions match this test device and layout. Require a stable, cached result.
def sample(point):
    last=None
    for _ in range(5):
        element=hit(*point)
        if pid_of(element)!=remote:
            return {'status':'outside AppEx'}
        value=describe(element)
        if last==value:return value
        last=value
        time.sleep(.12)
    return {'status':'unstable'}

for n in nodes:
    if n.get('Value') in ('Q','领取') and n['rect']:
        left,top,w,h=n['rect']
        points[n['Value']]=(left+w//2,top+h//2)
checks={k:sample(v) for k,v in points.items()}
end=window()
if start!=end:raise SystemExit('Window state changed during read. Repeat when stable.')
print(json.dumps(dict(start=start,remote=remote,points=points,hits=checks,nodes=nodes,end=end), ensure_ascii=False,indent=2))
