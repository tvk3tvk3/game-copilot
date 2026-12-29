"""Compare display policies in a stock scrcpy library process. Do not update system settings."""
import os, sys, subprocess as sp, time, secrets, re, json, contextlib
from pathlib import Path
root=Path(__file__).resolve().parent.parent
os.chdir(root)
os.environ['ADB']=str(root/'.tools/platform-tools/adb')
sys.path.insert(0,str(root))
from probe import *
PUBLIC=1
GROUP=1<<11
DEVICE=1<<15
ALWAYS=1<<12
NO_STEAL=1<<16
BASE=2|8|64|128|256|1024|8192|16384
presets={'stock':BASE|PUBLIC|GROUP|DEVICE|ALWAYS,'own':BASE|PUBLIC|GROUP|ALWAYS,'own-basic':BASE|PUBLIC|GROUP,'public':BASE|PUBLIC,'private-group':BASE|GROUP,'private':BASE,'private-focus':BASE|NO_STEAL,'public-focus':BASE|NO_STEAL|PUBLIC}
def run(mode,content,seconds):
    flags=presets[mode]
    s=select()
    name='e1'+secrets.token_hex(6)
    r=RUNS/name
    r.mkdir(mode=0o700)
    print(name,mode,content,flags,flush=True)
    jar='/data/local/tmp/'+name
    cmd=[ADB,'-s',s]
    proc=None
    try:
        for src,ext in [('work/power/e1.jar','.jar'),('.tools/scrcpy-macos-aarch64-v5.2/scrcpy-server','-sc.jar')]:
            adb('-s',s,'push',src,jar+ext)
        with (r/'scrcpy.log').open('w') as out:
            proc=sp.Popen(cmd+['shell','-T','CLASSPATH='+jar+'.jar:'+jar+'-sc.jar','app_process','/','E1Display',name,str(flags),str(seconds),content],stdout=out,stderr=sp.STDOUT,stdin=sp.PIPE)
        (r/'session.json').write_text(json.dumps(dict(serial=s,pid=proc.pid,package='com.tencent.mm' if content=='empty' else 'e1probe',size='720x1280',mode=mode,flags=flags)))
        log(r,event='start',mode=mode,content=content,flags=flags)
        until=time.monotonic()+seconds+5
        shot_seq=0
        while proc.poll() is None and time.monotonic()<until and not (r/'stop').exists():
            if (r/'shot').exists():
                (r/'shot').unlink()
                shot_seq+=1
                proc.stdin.write(b's');proc.stdin.flush()
                deadline=time.monotonic()+3.0
                shot_meta=None
                pat=re.compile(rf'^shot {shot_seq} frame=(\d+) ts=(\d+) elapsed=(\d+)$',re.M)
                while time.monotonic()<deadline:
                    m_shot=pat.search((r/'scrcpy.log').read_text(errors='replace'))
                    if m_shot:
                        shot_meta=dict(seq=shot_seq,frame=int(m_shot[1]),ts=int(m_shot[2]),elapsed=int(m_shot[3]))
                        break
                    time.sleep(.05)
                if shot_meta:
                    remote=f'{jar}_{shot_seq}.jpg'
                    tmp_local=r/f'latest.{shot_seq}.tmp.jpg'
                    seq_local=r/f'shot-{shot_seq:03d}.jpg'
                    try:
                        adb('-s',s,'pull',remote,str(tmp_local))
                        shell(s,'rm','-f',remote,remote+'.tmp')
                        seq_local.write_bytes(tmp_local.read_bytes())
                        os.replace(tmp_local,r/'latest.jpg')
                        log(r,event='shot_ok',file=seq_local.name,**shot_meta)
                    except SystemExit:
                        print('pull failed',shot_seq,flush=True)
                        log(r,event='shot_fail',seq=shot_seq,reason='pull_failed')
                else:
                    print('no frame',shot_seq,flush=True)
                    log(r,event='shot_fail',seq=shot_seq,reason='timeout')
            time.sleep(.12)
    finally:
        if proc and proc.poll() is None:
            with contextlib.suppress(OSError):
                proc.stdin.write(b'q');proc.stdin.flush()
            try:proc.wait(timeout=4)
            except sp.TimeoutExpired:proc.terminate()
        with contextlib.suppress(BaseException):shell(s,'sh','-c',f'rm -f {jar}*')
        (r/'ended').touch()
        log(r,event='end')
if __name__=='__main__':
    mode,content,seconds=sys.argv[1:]
    require(content=='empty' and 5<=int(seconds)<=1200,'Bad parameters')
    run(mode,content,int(seconds))
