"""E1 video only. New display, no launcher. No access to display 0's video or input."""
from probe import *
import socket, struct, contextlib
def serve(seconds):
    s=select()
    name='e1'+secrets.token_hex(6)
    r=RUNS/name
    r.mkdir(mode=0o700)
    print('Run:',name,flush=True)
    scid='%08x'%secrets.randbelow(2**31)
    jar='/data/local/tmp/'+name+'.jar'
    cmd=[ADB,'-s',s]
    target='localabstract:scrcpy_'+scid
    port=int(adb('-s',s,'forward','tcp:0',target))
    proc=conn=None
    try:
        adb('-s',s,'push',str(ROOT/'.tools/scrcpy-macos-aarch64-v5.2/scrcpy-server'),jar)
        opts=['5.2','scid='+scid,'tunnel_forward=true','audio=false','control=false','cleanup=false',
              'power_on=false','new_display=720x1280/320','vd_name='+name,'vd_system_decorations=false',
              'display_ime_policy=hide','video_bit_rate=3000000','max_fps=12','send_device_meta=false']
        with (r/'scrcpy.log').open('w') as out:
            proc=sp.Popen(cmd+['shell','CLASSPATH='+jar,'app_process','/','com.genymobile.scrcpy.Server',*opts],stdout=out,stderr=sp.STDOUT)
        (r/'session.json').write_text(json.dumps(dict(serial=s,pid=proc.pid,package='com.tencent.mm',size='720x1280')))
        log(r,event='start',mode='live-video-only')
        for _ in range(60):
            if proc.poll() is not None:raise SystemExit('Server quit')
            try:
                conn=socket.create_connection(('127.0.0.1',port),timeout=1)
                if conn.recv(1)==b'\0':break
            except OSError:pass
            if conn:conn.close()
            time.sleep(.1)
        else:raise SystemExit('No video socket')
        conn.settimeout(.5)
        until=time.monotonic()+seconds
        def read(n):
            data=bytearray()
            while len(data)<n:
                if time.monotonic()>until or (r/'stop').exists():raise StopIteration
                try:b=conn.recv(n-len(data))
                except socket.timeout:continue
                if not b: raise EOFError
                data+=b
            return data
        require(read(4)==b'h264','Expected H.264')
        count=0
        last=0
        config=b''
        while True:
            meta=read(12)
            if meta[0]&128:
                flags,w,h=struct.unpack('>III',meta)
                log(r,event='resolution',w=w,h=h)
                codec=av.CodecContext.create('h264','r')
                codec.thread_count=1
                continue
            pts,n=struct.unpack('>QI',meta)
            require(0<n<16777216,'invalid packet length')
            buf=read(n)
            if pts & (1<<62):
                config=bytes(buf)
                continue
            for frame in codec.decode(av.Packet(config+buf)):
                now=time.time()
                count+=1
                if now-last>=.24:
                    tmp=r/'latest.tmp'
                    frame.to_image().save(tmp,format='JPEG',quality=91)
                    tmp.replace(r/'latest.jpg')
                    if int(now)!=int(last):log(r,event='rx',frame=count,pts=(pts & ((1<<61)-1))/1e6)
                    last=now
            config=b''
    except (StopIteration,EOFError,KeyboardInterrupt):pass
    finally:
        (r/'ended').touch()
        if conn:conn.close()
        if proc:
            try:proc.wait(timeout=2)
            except sp.TimeoutExpired:proc.terminate()
        with contextlib.suppress(BaseException): adb('-s',s,'forward','--remove','tcp:'+str(port))
        with contextlib.suppress(BaseException): shell(s,'rm','-f',jar)
        log(r,event='end')
if __name__=='__main__':serve(900)
