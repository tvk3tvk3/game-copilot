"""Track E1. Android virtual-display experiment only. No default-display controls."""
import argparse, json, os, re, secrets, signal, subprocess as sp, sys, time
from pathlib import Path
import av
from PIL import Image

os.umask(0o077)
ROOT = Path(__file__).resolve().parent
RUNS = ROOT / 'runs'
ADB = os.environ['ADB']
def require(condition, reason):
    if not condition:
        raise SystemExit(reason)

def adb(*args, timeout=8):
    p = sp.run([ADB,*args],capture_output=True,text=True,timeout=timeout)
    require(p.returncode==0, 'ADB failed: '+p.stderr[:160])
    return p.stdout.strip()

def devices():
    return [x.split()[:2] for x in adb('devices').splitlines()[1:] if len(x.split())>=2]

def select():
    dev=devices()
    wanted=os.environ.get('ADB_SERIAL')
    if wanted:
        matched=[d for d in dev if d[0]==wanted]
        require(len(matched)==1,'Requested ADB_SERIAL not uniquely present: '+wanted)
        serial,status=matched[0]
    else:
        require(len(dev)==1,'Expected one connected device. Found '+str(len(dev)))
        serial,status=dev[0]
    require(status=='device','ADB status: '+status)
    require(not serial.startswith('emulator-') and shell(serial,'getprop','ro.kernel.qemu')!='1','Physical Android phone required')
    return serial

def shell(serial,*args):
    return adb('-s',serial,'shell',*args)

def status():
    ds=devices()
    print('ADB:',adb('version').splitlines()[1])
    print('Connections:',len(ds),[d[1] for d in ds])
    if not ds or len(ds)>1 or ds[0][1]!='device':return
    s=select()
    for key in ['ro.product.manufacturer','ro.product.model','ro.build.version.release','ro.build.version.sdk']:
        print(key, shell(s,'getprop',key))
    print('WeChat installed:',bool(shell(s,'pm','path','com.tencent.mm')))
    print('Secondary activities feature:',shell(s,'pm','has-feature','android.software.activities_on_secondary_displays'))
    print('Input display option:', '-d' in shell(s,'input','help'))

def session(name):
    require(re.fullmatch(r'e1[0-9a-f]{12}',name),'Invalid run')
    r=RUNS/name
    require((r/'session.json').is_file(),'Run missing')
    return r,json.loads((r/'session.json').read_text())

def log(r,**data):
    with (r/'events.jsonl').open('a') as f:
        print(json.dumps(dict(at=time.time(),**data)),file=f)

def run(pkg,seconds,landscape):
    require(re.fullmatch(r'[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+',pkg),'Specify an exact installed package name')
    require(10<=seconds<=900,'Limit must be 10..900 seconds')
    s=select()
    require(shell(s,'pm','path',pkg).startswith('package:'),'App missing')
    name='e1'+secrets.token_hex(6)
    r=RUNS/name
    r.mkdir(mode=0o700)
    print('Run:',name,flush=True)
    size='1280x720' if landscape else '720x1280'
    cmd=['scrcpy' ,'--serial',s,'--vd-name='+name,'--new-display='+size+'/320',
         '--no-window','--no-audio','--no-clipboard-autosync','--no-power-on',
         '--display-ime-policy=hide','--no-vd-system-decorations','--no-terminal-title',
         '--max-fps=15','--video-bit-rate=3M','--video-codec-options=i-frame-interval=1',
         '--record='+str(r/'video.mkv'),'--time-limit='+str(seconds),'--start-app='+pkg]
    with (r/'scrcpy.log').open('w') as out:
        proc=sp.Popen(cmd,stdout=out,stderr=sp.STDOUT)
        try:
            (r/'session.json').write_text(json.dumps(dict(serial=s,pid=proc.pid,package=pkg,size=size)))
            log(r,event='start',package=pkg)
            until=time.monotonic()+seconds+25
            while proc.poll() is None and not (r/'stop').exists() and time.monotonic()<until:
                time.sleep(.3)
        finally:
            if proc.poll() is None:
                proc.send_signal(signal.SIGINT)
                try:proc.wait(timeout=5)
                except sp.TimeoutExpired:
                    proc.terminate()
                    proc.wait(timeout=4)
            (r/'ended').touch()
            log(r,event='end',returncode=proc.returncode)
    require(proc.returncode==0,'scrcpy stopped with error. Check private log in runs/'+name)

def guard(r,meta):
    require(not any((r/f).exists() for f in ('stop','ended')),'Run inactive')
    os.kill(meta['pid'],0)
    require(devices()==[[meta['serial'],'device']],'Device missing, changed or ambiguous')
    raw=(r/'scrcpy.log').read_text(errors='replace')
    matches=re.findall(r'New display: (\d+)x(\d+)/\d+ \(id=(\d+)\)',raw)
    require(len(matches)==1,'No unique new-display confirmation')
    width,height,d=map(int,matches[0])
    require(d>0 and f'{width}x{height}'==meta.get('size','720x1280'),'Unsafe display id or geometry')
    s=meta['serial']
    displays=shell(s,'dumpsys','display')
    named=[line for line in displays.splitlines() if f'mBaseDisplayInfo=DisplayInfo{{"{r.name}", displayId {d},' in line]
    require(len(named)==1,'Named display not verified')
    require(re.search(r'\bstate ON\b',named[0]),'Virtual display is not ON')
    if meta['package']=='com.tencent.mm':
        require((r/'latest.jpg').exists() and 0<=time.time()-(r/'latest.jpg').stat().st_mtime<2,'No fresh WeChat video')
        task=meta.get('game_task')
        require(isinstance(task,int) and task>0,'No bound game task')
        stack=shell(s,'am','stack','list')
        require(re.search(rf'(?m)^RootTask id={task} .*displayId={d} .*\n(?: +configuration=.*\n)? +taskId={task}: com\.tencent\.mm/com\.tencent\.mm\.plugin\.appbrand\.ui\.AppBrandUI[0-9]* .*visible=true ',stack),'Game task no longer on this display')
    # Only inspect per-display window focus. Never print or store other windows.
    windows=shell(s,'dumpsys','window','displays')
    sections=re.split(r'(?m)^\s*Display: mDisplayId=(\d+)\b',windows)
    block=[b for i,b in zip(sections[1::2],sections[2::2]) if int(i)==d]
    require(len(block)==1,'Cannot verify display window section')
    focuses=re.findall(r'(?m)^\s*mCurrentFocus=([^\n]+)',block[0])
    require(len(focuses)==1 and re.search(r'\s'+re.escape(meta['package'])+r'/',focuses[0]),'Target package not focused on virtual display')
    if meta['package']=='com.tencent.mm':
        require(re.search(r'com\.tencent\.mm/com\.tencent\.mm\.plugin\.appbrand\.ui\.AppBrandUI[0-9]*[} ]',focuses[0]),'Wrong WeChat activity')
    require(re.search(rf'\bcur={width}x{height}\b',block[0]),'Display has rotated or resized, or size unknown')
    require(not (r/'ended').exists() and not (r/'stop').exists(),'Session ended')
    return d,width,height

def snapshot(r):
    video=r/'video.mkv'
    require(video.exists() and video.stat().st_size>0,'No encoded data yet')
    with av.open(str(video),mode='r') as f:
        stream=f.streams.video[0]
        last=None
        for frame in f.decode(stream):
            last=frame
        require(last is not None,'No complete frame available')
        stamp=time.time_ns()
        path=r/('frame-'+str(stamp)+'.png')
        last.to_image().save(path)
        print(path, 'video PTS (s)',last.time)
        log(r,event='frame',file=path.name,pts=last.time,width=last.width,height=last.height)

def tap(r,meta,x,y):
    require(0<=x<=1 and 0<=y<=1,'Normalized coordinates must be within [0,1]')
    d,w,h=guard(r,meta)
    px,py=round(x*(w-1)),round(y*(h-1))
    start=time.monotonic()
    result=shell(meta['serial'],'input','touchscreen','-d',str(d),'tap',str(px),str(py))
    duration=round((time.monotonic()-start)*1000,2)
    log(r,event='tap_request',display=d,x=x,y=y,adb_ms=duration,output_empty=not result)
    require(not result,'Unexpected shell output. Stop and inspect before any further action.')
    print('ADB request finished in',duration,'ms. Application result unverified.')
    guard(r,meta)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest='action',required=True)
    sub.add_parser('status')
    new=sub.add_parser('run')
    new.add_argument('package')
    new.add_argument('--landscape',action='store_true')
    new.add_argument('--seconds',type=int,default=300)
    for action in ('check','frame','stop','tap'):
        p=sub.add_parser(action)
        p.add_argument('run')
        if action=='tap':
            p.add_argument('x',type=float)
            p.add_argument('y',type=float)
            p.add_argument('--one-reviewed-tap',action='store_true',required=True)
    a=parser.parse_args()
    if a.action=='status':return status()
    if a.action=='run':return run(a.package,a.seconds,a.landscape)
    r,m=session(a.run)
    if a.action=='stop':(r/'stop').touch()
    elif a.action=='frame':snapshot(r)
    elif a.action=='check':print('Verified display:',guard(r,m))
    elif a.action=='tap':tap(r,m,a.x,a.y)

if __name__=='__main__':
    try:main()
    except (OSError,sp.SubprocessError,av.error.FFmpegError) as e:
        sys.exit(str(e))
