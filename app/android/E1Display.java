import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.MotionEvent;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.InputStreamReader;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/**
 * E1Display v2:
 * - Creates a private-focus virtual display (720x1280/320)
 * - Streams ~12fps in-memory JPEG frames over stdout using framed binary packets:
 *     [4B magic "E1FR" | 4B len | 8B frameNo | 8B tsMs | JPEG bytes]
 *     [4B magic "E1LG" | 4B len | UTF-8 log line]
 * - Injects low-latency touch gestures directly via InputManager on the virtual display:
 *     D x y | M x y | U x y | T x y | L x y ms | W x1 y1 x2 y2 ms | F fps | Q
 */
public final class E1Display {
  static final int W = 1080, H = 1920;
  static final int STREAM_W = 540, STREAM_H = 960;
  static final int MAGIC_FRAME = 0x45314652; // "E1FR"
  static final int MAGIC_LOG   = 0x45314C47; // "E1LG"

  static VirtualDisplay vd;
  static int displayId = -1;
  static ImageReader reader;
  static Handler mainHandler;
  static final AtomicLong frames = new AtomicLong();
  static volatile long minFrameIntervalMs = 83; // ~12 fps default
  static long lastSentElapsed = 0;

  static final Object outLock = new Object();
  static DataOutputStream out;
  static final ByteArrayOutputStream jpegBuf = new ByteArrayOutputStream(96 * 1024);

  // InputManager reflection handles (from scrcpy ServiceManager)
  static Object inputManager;
  static Method injectMethod;
  static Method setDisplayIdMethod;
  static volatile long activeDownTime = 0;
  static final ExecutorService inputExec = Executors.newSingleThreadExecutor();

  static void sendLog(String msg) {
    try {
      byte[] data = msg.getBytes(StandardCharsets.UTF_8);
      synchronized (outLock) {
        out.writeInt(MAGIC_LOG);
        out.writeInt(data.length);
        out.write(data);
        out.flush();
      }
    } catch (Exception ignored) {}
  }

  static void sendFrame(long frameNo, long tsMs, byte[] jpeg, int len) {
    try {
      synchronized (outLock) {
        out.writeInt(MAGIC_FRAME);
        out.writeInt(16 + len);
        out.writeLong(frameNo);
        out.writeLong(tsMs);
        out.write(jpeg, 0, len);
        out.flush();
      }
    } catch (Exception ignored) {}
  }

  static void onImage(ImageReader ir) {
    try (Image im = ir.acquireLatestImage()) {
      if (im == null) return;
      long curFrame = frames.incrementAndGet();
      long nowElapsed = SystemClock.elapsedRealtime();
      if (nowElapsed - lastSentElapsed < minFrameIntervalMs) {
        return;
      }
      lastSentElapsed = nowElapsed;

      Image.Plane plane = im.getPlanes()[0];
      int stride = plane.getRowStride();
      Bitmap b = Bitmap.createBitmap(stride / 4, H, Bitmap.Config.ARGB_8888);
      b.copyPixelsFromBuffer(plane.getBuffer());
      Bitmap cropped = (stride / 4 == W) ? b : Bitmap.createBitmap(b, 0, 0, W, H);
      Bitmap scaled = Bitmap.createScaledBitmap(cropped, STREAM_W, STREAM_H, false);
      jpegBuf.reset();
      scaled.compress(Bitmap.CompressFormat.JPEG, 70, jpegBuf);
      if (scaled != cropped) scaled.recycle();
      if (cropped != b) cropped.recycle();
      b.recycle();

      byte[] raw = jpegBuf.toByteArray();
      sendFrame(curFrame, System.currentTimeMillis(), raw, raw.length);
    } catch (Exception e) {
      sendLog("ERR frame " + e);
    }
  }

  static void initInputManager() {
    try {
      Class<?> sm = Class.forName("com.genymobile.scrcpy.wrappers.ServiceManager");
      inputManager = sm.getMethod("getInputManager").invoke(null);
      injectMethod = inputManager.getClass().getMethod("injectInputEvent", InputEvent.class, int.class);
      try {
        setDisplayIdMethod = inputManager.getClass().getMethod("setDisplayId", InputEvent.class, int.class);
      } catch (NoSuchMethodException e) {
        setDisplayIdMethod = InputEvent.class.getMethod("setDisplayId", int.class);
      }
      sendLog("INPUT_READY");
    } catch (Exception e) {
      sendLog("WARN input_init_failed " + e);
    }
  }

  static void injectTouch(int action, float x, float y, long downTime, long eventTime) throws Exception {
    if (inputManager == null || injectMethod == null) {
      throw new IllegalStateException("InputManager unavailable");
    }
    MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[1];
    props[0] = new MotionEvent.PointerProperties();
    props[0].id = 0;
    props[0].toolType = MotionEvent.TOOL_TYPE_FINGER;

    MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[1];
    coords[0] = new MotionEvent.PointerCoords();
    coords[0].x = x;
    coords[0].y = y;
    coords[0].pressure = (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) ? 0f : 1f;
    coords[0].size = 1f;

    MotionEvent ev = MotionEvent.obtain(
        downTime, eventTime, action, 1, props, coords,
        0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0
    );
    try {
      if (setDisplayIdMethod.getParameterCount() == 2) {
        setDisplayIdMethod.invoke(null, ev, displayId);
      } else {
        setDisplayIdMethod.invoke(ev, displayId);
      }
      injectMethod.invoke(inputManager, ev, 0);
    } finally {
      ev.recycle();
    }
  }

  static void handleCommand(String line) {
    String[] p = line.trim().split("\\s+");
    if (p.length == 0 || p[0].isEmpty()) return;
    String op = p[0];
    try {
      if ("Q".equals(op) || "q".equals(op)) {
        mainHandler.post(() -> {
          try { if (vd != null) vd.release(); } catch (Exception ignored) {}
          try { if (reader != null) reader.close(); } catch (Exception ignored) {}
          System.exit(0);
        });
        return;
      }
      if ("F".equals(op) && p.length >= 2) {
        int fps = Math.max(1, Math.min(30, Integer.parseInt(p[1])));
        minFrameIntervalMs = 1000L / fps;
        sendLog("FPS " + fps);
        return;
      }
      if ("D".equals(op) && p.length >= 3) {
        float x = Float.parseFloat(p[1]), y = Float.parseFloat(p[2]);
        long now = SystemClock.uptimeMillis();
        activeDownTime = now;
        injectTouch(MotionEvent.ACTION_DOWN, x, y, now, now);
      } else if ("M".equals(op) && p.length >= 3) {
        float x = Float.parseFloat(p[1]), y = Float.parseFloat(p[2]);
        long now = SystemClock.uptimeMillis();
        long dt = activeDownTime > 0 ? activeDownTime : now;
        injectTouch(MotionEvent.ACTION_MOVE, x, y, dt, now);
      } else if ("U".equals(op) && p.length >= 3) {
        float x = Float.parseFloat(p[1]), y = Float.parseFloat(p[2]);
        long now = SystemClock.uptimeMillis();
        long dt = activeDownTime > 0 ? activeDownTime : now;
        injectTouch(MotionEvent.ACTION_UP, x, y, dt, now);
        activeDownTime = 0;
      } else if ("T".equals(op) && p.length >= 3) {
        float x = Float.parseFloat(p[1]), y = Float.parseFloat(p[2]);
        long t0 = SystemClock.uptimeMillis();
        injectTouch(MotionEvent.ACTION_DOWN, x, y, t0, t0);
        Thread.sleep(35);
        injectTouch(MotionEvent.ACTION_UP, x, y, t0, SystemClock.uptimeMillis());
      } else if ("L".equals(op) && p.length >= 4) {
        float x = Float.parseFloat(p[1]), y = Float.parseFloat(p[2]);
        long dur = Math.max(200, Math.min(5000, Long.parseLong(p[3])));
        long t0 = SystemClock.uptimeMillis();
        injectTouch(MotionEvent.ACTION_DOWN, x, y, t0, t0);
        Thread.sleep(dur);
        injectTouch(MotionEvent.ACTION_UP, x, y, t0, SystemClock.uptimeMillis());
      } else if ("W".equals(op) && p.length >= 6) {
        float x1 = Float.parseFloat(p[1]), y1 = Float.parseFloat(p[2]);
        float x2 = Float.parseFloat(p[3]), y2 = Float.parseFloat(p[4]);
        long dur = Math.max(80, Math.min(3000, Long.parseLong(p[5])));
        int steps = Math.max(4, (int) (dur / 16));
        long t0 = SystemClock.uptimeMillis();
        injectTouch(MotionEvent.ACTION_DOWN, x1, y1, t0, t0);
        for (int i = 1; i <= steps; i++) {
          Thread.sleep(Math.max(8, dur / steps));
          float frac = (float) i / steps;
          float cx = x1 + (x2 - x1) * frac;
          float cy = y1 + (y2 - y1) * frac;
          injectTouch(MotionEvent.ACTION_MOVE, cx, cy, t0, SystemClock.uptimeMillis());
        }
        injectTouch(MotionEvent.ACTION_UP, x2, y2, t0, SystemClock.uptimeMillis());
      }
    } catch (Exception e) {
      sendLog("ERR cmd " + op + " " + e);
    }
  }

  public static void main(String[] args) throws Exception {
    String name = args[0];
    int flags = Integer.parseInt(args[1]);
    if (!name.matches("e1[a-f0-9]{12}")) throw new IllegalArgumentException();
    int seconds = Math.min(3600, Integer.parseInt(args[2]));
    int dpi = args.length >= 4 ? Math.max(160, Math.min(480, Integer.parseInt(args[3]))) : 420;

    out = new DataOutputStream(new BufferedOutputStream(System.out, 128 * 1024));
    Looper.prepareMainLooper();
    Class.forName("com.genymobile.scrcpy.Workarounds").getMethod("apply").invoke(null);
    Object dm = Class.forName("com.genymobile.scrcpy.wrappers.ServiceManager")
        .getMethod("getDisplayManager").invoke(null);

    mainHandler = new Handler(Looper.myLooper());
    reader = ImageReader.newInstance(W, H, PixelFormat.RGBA_8888, 3);
    reader.setOnImageAvailableListener(E1Display::onImage, mainHandler);

    vd = (VirtualDisplay) dm.getClass()
        .getMethod("createNewVirtualDisplay", String.class, int.class, int.class, int.class, android.view.Surface.class, int.class)
        .invoke(dm, name, W, H, dpi, reader.getSurface(), flags);
    if (vd == null || vd.getDisplay().getDisplayId() <= 0) {
      throw new IllegalStateException("No new display");
    }
    displayId = vd.getDisplay().getDisplayId();
    initInputManager();
    sendLog("READY id=" + displayId);

    final long end = SystemClock.elapsedRealtime() + seconds * 1000L;
    mainHandler.postDelayed(new Runnable() {
      public void run() {
        if (SystemClock.elapsedRealtime() > end) {
          try { vd.release(); } catch (Exception ignored) {}
          try { reader.close(); } catch (Exception ignored) {}
          System.exit(0);
          return;
        }
        mainHandler.postDelayed(this, 2000);
      }
    }, 2000);

    Thread cmdThread = new Thread(() -> {
      try (BufferedReader br = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
        String line;
        while ((line = br.readLine()) != null) {
          final String cmdLine = line;
          inputExec.execute(() -> handleCommand(cmdLine));
        }
      } catch (Exception ignored) {}
      mainHandler.post(() -> {
        try { if (vd != null) vd.release(); } catch (Exception ignored) {}
        try { if (reader != null) reader.close(); } catch (Exception ignored) {}
        System.exit(0);
      });
    });
    cmdThread.setDaemon(true);
    cmdThread.start();
    Looper.loop();
  }
}
