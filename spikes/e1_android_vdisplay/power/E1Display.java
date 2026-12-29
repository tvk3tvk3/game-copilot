

import android.graphics.*;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.*;
import android.view.*;
import java.io.File;
import java.io.FileOutputStream;
import java.util.concurrent.atomic.AtomicLong;

/** Runs in a separate adb shell process using the stock scrcpy server library. */
public final class E1Display {
  static final int W=720,H=1280;
  static VirtualDisplay vd;

  static ImageReader reader;
  static AtomicLong frames=new AtomicLong(),changes=new AtomicLong();
  static int previous=0;
  static long lastFrame=0;
  static volatile int pendingShotSeq=0;
  static int reqSeq=0;
  static String name;
  static Handler h;
  static void image(ImageReader ir) {
    try (Image im=ir.acquireLatestImage()) {
      if(im==null)return;
      long curFrame=frames.incrementAndGet();
      lastFrame=SystemClock.elapsedRealtime();
      Image.Plane plane=im.getPlanes()[0];
      int stride=plane.getRowStride();
      java.nio.ByteBuffer buf=plane.getBuffer();
      int sample=0;
      for(int y=16;y<H;y+=24)for(int x=16;x<W;x+=24)sample=sample*31+buf.getInt(stride*y+x*4);
      if(sample!=previous){previous=sample;changes.incrementAndGet();}
      int seq=pendingShotSeq;
      if(seq>0) {
        pendingShotSeq=0;
        Bitmap b=Bitmap.createBitmap(stride/4,H,Bitmap.Config.ARGB_8888);
        b.copyPixelsFromBuffer(buf);
        Bitmap cropped=Bitmap.createBitmap(b,0,0,W,H);
        File tmp=new File("/data/local/tmp/"+name+"_"+seq+".jpg.tmp");
        File dst=new File("/data/local/tmp/"+name+"_"+seq+".jpg");
        try(FileOutputStream stream=new FileOutputStream(tmp)){
          cropped.compress(Bitmap.CompressFormat.JPEG,90,stream);
          stream.getFD().sync();
        }
        cropped.recycle();
        b.recycle();
        if(!tmp.renameTo(dst))throw new IllegalStateException("rename failed for "+dst);
        System.out.println("shot "+seq+" frame="+curFrame+" ts="+System.currentTimeMillis()+" elapsed="+lastFrame);
      }
    }catch(Exception e){System.out.println("frame error "+e);}
  }
  public static void main(String[] args)throws Exception{
    name=args[0]; int flags=Integer.parseInt(args[1]);
    if(!name.matches("e1[a-f0-9]{12}"))throw new IllegalArgumentException();
    int seconds=Math.min(1200,Integer.parseInt(args[2]));
    Looper.prepareMainLooper();
    Class.forName("com.genymobile.scrcpy.Workarounds").getMethod("apply").invoke(null);
    Object dm=Class.forName("com.genymobile.scrcpy.wrappers.ServiceManager").getMethod("getDisplayManager").invoke(null);
    h=new Handler(Looper.myLooper());
    reader=ImageReader.newInstance(W,H,PixelFormat.RGBA_8888,3);
    reader.setOnImageAvailableListener(E1Display::image,h);
    vd=(VirtualDisplay)dm.getClass().getMethod("createNewVirtualDisplay",String.class,int.class,int.class,int.class,Surface.class,int.class)
        .invoke(dm,name,W,H,320,reader.getSurface(),flags);
    if(vd==null||vd.getDisplay().getDisplayId()<=0)throw new IllegalStateException("No new display");
    System.out.println("New display: 720x1280/320 (id="+vd.getDisplay().getDisplayId()+")");
    final long end=SystemClock.elapsedRealtime()+seconds*1000L;
    h.post(new Runnable(){
      public void run(){
        long now=SystemClock.elapsedRealtime();
        if(now>end){vd.release();reader.close();System.exit(0);return;}
        System.out.println("tick "+System.currentTimeMillis()+" state="+vd.getDisplay().getState()+" frames="+frames.get()+" changes="+changes.get()+" age="+(now-lastFrame));
        h.postDelayed(this,1000);
      }
    });
    Thread commands=new Thread(()->{
      try{int b;while((b=System.in.read())!=-1){
        if(b=='s')h.post(()->pendingShotSeq=++reqSeq);
        if(b=='q')break;
      }}catch(Exception ignored){}
      h.post(()->{vd.release();reader.close();System.exit(0);});
    });
    commands.setDaemon(true);commands.start();
    Looper.loop();
  }
}
