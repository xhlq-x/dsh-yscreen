package dsh;

import android.content.Context;
import android.content.Intent;
import android.content.ComponentName;
import android.app.PendingIntent;
import android.app.ActivityOptions;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.hardware.input.InputManager;
import android.view.InputEvent;
import android.view.MotionEvent;
import android.media.Image;
import android.media.ImageReader;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.os.Looper;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;

import java.io.*;
import java.net.*;
import java.nio.ByteBuffer;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;

/**
 * Android 12+ shell-uid virtual display daemon for DSH (Vs12Daemon).
 * - Flags fallback: TRUSTED -> non-TRUSTED with OWN_FOCUS(1<<14) -> PUBLIC|TOUCH|OWN_CONTENT.
 * - All HTTP endpoints bound to 127.0.0.1; token required via X-Token except /health.
 */
public class Vs12Daemon {
  static int PORT = 18260;
  static String TOKEN = "";
  static Context ctx;
  static HandlerThread ht;
  static final long EPOCH = System.currentTimeMillis();

  static final int FLAG_PUBLIC = 1;
  static final int FLAG_OWN_CONTENT = 1 << 3; // 8
  static final int FLAG_TRUSTED = 1 << 10; // 1024
  static final int FLAG_TOUCH = 1 << 6; // 64
  static final int FLAG_OWN_FOCUS = 1 << 14; // 16384

  static final int DEFAULT_DPI = 260;
  static class Slot {
    VirtualDisplay vd;
    ImageReader reader;
    int id = -1, w, h, dpi, flags;
    boolean trusted;
    volatile int frames = 0;
    byte[] jpeg; int jpegFrame = -1, jpegW = -1, jpegQ = -1;
    // Pixel stats computed from the same Image frame (no second decode on the plugin side).
    int statFrame = -1; float statAvgLum = -1f, statDarkRatio = -1f;
    // 64x64 grayscale sample (base64) for the plugin's unchanged-frame check; avoids a second decode.
    String statSig = null;
    final Object lock = new Object();
    Image held = null;
    String lastPkg = "";
  }
  static Slot[] slots = new Slot[8];

  static Context shellContext() throws Exception {
    Class<?> at = Class.forName("android.app.ActivityThread");
    Object thr = at.getMethod("systemMain").invoke(null);
    Context sys = (Context) at.getMethod("getSystemContext").invoke(thr);
    return sys.createPackageContext("com.android.shell", 0);
  }

  static void attach(final Slot s, ImageReader r) {
    r.setOnImageAvailableListener(new ImageReader.OnImageAvailableListener() {
      public void onImageAvailable(ImageReader rr) {
        Image img = null;
        try {
          img = rr.acquireLatestImage();
          if (img == null) return;
          Image old;
          synchronized (s.lock) { old = s.held; s.held = img; s.frames++; s.jpeg = null; s.statFrame = -1; s.statSig = null; }
          if (old != null) { try { old.close(); } catch (Throwable t) {} }
        } catch (Throwable t) {
          if (img != null) { try { img.close(); } catch (Throwable t2) {} }
        }
      }
    }, new Handler(ht.getLooper()));
  }

  static synchronized Slot createSlot(int index, int w, int h, int dpi) throws Exception {
    DisplayManager dm = (DisplayManager) ctx.getSystemService(Context.DISPLAY_SERVICE);
    int[] candidates = {
      FLAG_PUBLIC | FLAG_TOUCH | FLAG_OWN_FOCUS | FLAG_TRUSTED | FLAG_OWN_CONTENT,
      FLAG_PUBLIC | FLAG_TOUCH | FLAG_OWN_FOCUS | FLAG_OWN_CONTENT,
      FLAG_PUBLIC | FLAG_TOUCH | FLAG_OWN_CONTENT
    };
    for (int f : candidates) {
      ImageReader r = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 3);
      try {
        VirtualDisplay vd = dm.createVirtualDisplay("dsh-vs12-" + index, w, h, dpi, r.getSurface(), f);
        if (vd == null) { r.close(); continue; }
        Slot s = new Slot();
        s.vd = vd; s.reader = r; s.w = w; s.h = h; s.dpi = dpi; s.flags = f;
        s.trusted = (f & FLAG_TRUSTED) != 0;
        s.id = vd.getDisplay().getDisplayId();
        attach(s, r);
        slots[index] = s;
        System.out.println("SLOT[" + index + "] id=" + s.id + " " + w + "x" + h + "@" + dpi + " flags=" + f + " trusted=" + s.trusted);
        System.out.flush();
        return s;
      } catch (Throwable t) {
        System.out.println("SLOT[" + index + "] try flags=" + f + " failed: " + t);
        System.out.flush();
        try { r.close(); } catch (Throwable t2) {}
      }
    }
    return null;
  }

  // Remove recents cards belonging to packages launched on our virtual displays.
  // Tracks every package we ever launched (s.lastPkg), and removes recents tasks whose base/top package matches.
  static void cleanPkgTasks(String pkg) {
    try {
      Class<?> atmCls = Class.forName("android.app.ActivityTaskManager");
      Object atm = atmCls.getMethod("getService").invoke(null);
      Method removeTask = null;
      for (Method m : atm.getClass().getMethods()) {
        if (m.getName().equals("removeTask") && m.getParameterTypes().length == 1) { removeTask = m; break; }
      }
      if (removeTask == null) return;
      // Use `cmd activity stack list` which prints "taskId=XXXX: <pkg>/... displayId=Y" on one line
      java.util.HashSet<String> displayIds = new java.util.HashSet<String>();
      for (Slot s : slots) if (s != null) displayIds.add(String.valueOf(s.id));
      String stacks = runShClean("cmd activity stack list 2>/dev/null");
      java.util.HashSet<String> taskIds = new java.util.HashSet<String>();
      for (String l : stacks.split("\n")) {
        for (String did : displayIds) {
          if (l.contains("displayId=" + did + " ") || l.contains("displayId=" + did)) {
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("taskId=([0-9]+)").matcher(l);
            if (m.find()) taskIds.add(m.group(1));
          }
        }
      }
      for (String tid : taskIds) { try { removeTask.invoke(atm, Integer.parseInt(tid)); } catch (Throwable ignore) {} }
      // Sweep per-Recent-block: block must contain pkg=... AND mCallingPackage=com.android.shell (our launches)
      String rec = runShClean("dumpsys activity recents 2>/dev/null");
      String[] blocks = rec.split("(?=\\s*\\* Recent #)");
      for (String b : blocks) {
        if (!b.contains("mCallingPackage=com.android.shell")) continue;
        if (b.contains("pkg=" + pkg + " ") || b.contains("affinity=" + "1000:" + pkg)) {
          java.util.regex.Matcher m = java.util.regex.Pattern.compile("#([0-9]+) ").matcher(b);
          if (m.find()) {
            int tid = Integer.parseInt(m.group(1));
            try { Object r = removeTask.invoke(atm, tid); System.out.println("REMOVED_TASK " + tid + " pkg=" + pkg + " -> " + r); } catch (Throwable ignore) {}
          }
        }
      }
    } catch (Throwable ignore) {}
  }

  // Clean shell exec: per-thread, unset CLASSPATH, read raw bytes (UTF-8 safe), kill process group on timeout.
  static String runShClean(String cmd) {
    return runShClean(cmd, 20000L);
  }
  static String runShClean(final String cmd, final long timeoutMs) {
    StringBuilder sb = new StringBuilder();
    Process p = null;
    try {
      ProcessBuilder pb = new ProcessBuilder("sh", "-c", "unset CLASSPATH; exec setsid sh -c " + shellQuote(cmd));
      pb.redirectErrorStream(true);
      p = pb.start();
      final InputStream in = p.getInputStream();
      final boolean[] finished = {false};
      final Thread reader = new Thread(new Runnable() { public void run() {
        try {
          byte[] buf = new byte[8192];
          int n;
          ByteArrayOutputStream all = new ByteArrayOutputStream();
          while ((n = in.read(buf)) >= 0) {
            all.write(buf, 0, n);
            if (all.size() > 4 * 1024 * 1024) break;
          }
          synchronized (sb) { sb.append(new String(all.toByteArray(), StandardCharsets.UTF_8)); }
        } catch (Throwable ignore) {}
      }});
      reader.setDaemon(true);
      reader.start();
      long start = System.currentTimeMillis();
      while (true) {
        try { p.exitValue(); finished[0] = true; break; }
        catch (IllegalThreadStateException e) {
          if (System.currentTimeMillis() - start > timeoutMs) {
            String pidStr = "";
            try { Object pv = Process.class.getMethod("pid").invoke(p); pidStr = String.valueOf(pv); } catch (Throwable ignore) {}
            if (pidStr.length() > 0) runShRaw("kill -9 -" + pidStr + " 2>/dev/null; kill -9 " + pidStr + " 2>/dev/null", 1500);
            p.destroy();
            break;
          }
          Thread.sleep(30);
        }
      }
      reader.join(800);
    } catch (Throwable t) {
      sb.append("[ERR:").append(t.toString()).append("]");
    } finally {
      if (p != null) try { p.getOutputStream().close(); } catch (Throwable ignore) {}
    }
    return sb.toString();
  }
  static String runShRaw(String cmd, long timeoutMs) {
    try {
      Process p = new ProcessBuilder("sh", "-c", cmd).start();
      Thread.sleep(Math.min(timeoutMs, 1500));
      p.destroy();
      return "";
    } catch (Throwable t) { return ""; }
  }
  static String shellQuote(String s) {
    return "'" + s.replace("'", "'\\''") + "'";
  }

  // Short-lived (2s) activity snapshot shared by topResumedLine & slotTopTask so
  // /info forks at most one dumpsys process instead of 3 serial shell pipelines.
  static String cachedActDump = null;
  static long cachedActDumpAt = 0L;
  static synchronized String activityDump() {
    long now = SystemClock.uptimeMillis();
    if (cachedActDump != null && now - cachedActDumpAt < 2000) return cachedActDump;
    String out = runShClean("dumpsys activity activities 2>/dev/null", 8000);
    cachedActDump = out;
    cachedActDumpAt = now;
    return out;
  }

  static String topResumedLine() {
    String out = activityDump();
    for (String l : out.split("\n")) {
      String t = l.trim();
      if (t.startsWith("topResumedActivity") || t.startsWith("mResumedActivity")) return t;
    }
    return "";
  }

  static boolean displayHasPkg(int displayId, String pkg) {
    String out = runShClean("dumpsys activity activities 2>/dev/null");
    boolean inDisplay = false;
    for (String l : out.split("\n")) {
      if (l.matches(".*Display #\\d+.*")) {
        try {
          int d = Integer.parseInt(l.replaceAll(".*Display #(\\d+).*", "$1"));
          inDisplay = (d == displayId);
        } catch (Throwable ignore) {}
      }
      if (inDisplay && l.contains(pkg)) return true;
    }
    return false;
  }

  static String slotTopTask(int idx, Slot s) {
    String out = activityDump();
    StringBuilder found = new StringBuilder();
    int curDisplay = -1;
    StringBuilder fallback = new StringBuilder();
    for (String l : out.split("\n")) {
      String t = l.trim();
      if (t.startsWith("Display #")) {
        try { curDisplay = Integer.parseInt(t.substring(9, t.indexOf(' ', 9))); } catch (Throwable ignore) {}
        continue;
      }
      if (curDisplay != s.id) continue;
      if (t.contains("taskId=") || t.startsWith("Task{")) {
        if (found.length() < 400) {
          if (found.length() > 0) found.append('\n');
          found.append(t.length() > 180 ? t.substring(0, 180) : t);
        }
        if (s.lastPkg != null && s.lastPkg.length() > 0 && t.contains(s.lastPkg)) return t.length() > 180 ? t.substring(0, 180) : t;
      }
    }
    return found.toString();
  }

  static byte[] jpeg(Slot s, int maxW, int quality) {
    synchronized (s.lock) {
      if (s.held == null) return null;
      if (s.jpeg != null && s.jpegFrame == s.frames && s.jpegW == maxW && s.jpegQ == quality) return s.jpeg;
      Image img = s.held;
      int w = img.getWidth(), h = img.getHeight();
      Image.Plane pl = img.getPlanes()[0];
      ByteBuffer buf = pl.getBuffer();
      int rs = pl.getRowStride(), ps = pl.getPixelStride();
      Bitmap bmp = null, out = null;
      try {
        if (ps == 4 && rs == w * 4) {
          bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
          buf.rewind();
          bmp.copyPixelsFromBuffer(buf);
        } else {
          int[] px = new int[w * h];
          for (int y = 0; y < h; y++) { int b = y * rs;
            for (int x = 0; x < w; x++) { int o = b + x * ps;
              px[y * w + x] = 0xFF000000 | ((buf.get(o) & 0xFF) << 16) | ((buf.get(o + 1) & 0xFF) << 8) | (buf.get(o + 2) & 0xFF); } }
          bmp = Bitmap.createBitmap(px, w, h, Bitmap.Config.ARGB_8888);
        }
        // Luminance stats from the RGBA frame itself: same cost as the copy we already do.
        computeStats(s, bmp);
        out = bmp;
        if (maxW > 0 && w > maxW) { int nh = (int) ((long) h * maxW / w); out = Bitmap.createScaledBitmap(bmp, maxW, nh, true); }
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        out.compress(Bitmap.CompressFormat.JPEG, quality, bo);
        s.jpeg = bo.toByteArray(); s.jpegFrame = s.frames; s.jpegW = maxW; s.jpegQ = quality;
        return s.jpeg;
      } catch (Throwable t) { return null; }
      finally { if (out != null && out != bmp) out.recycle(); if (bmp != null) bmp.recycle(); }
    }
  }

  // Average luminance, fraction of near-black pixels, and a 64x64 grayscale sample,
  // all sampled from the RGBA bitmap so the plugin never decodes the JPEG a second time.
  static void computeStats(Slot s, Bitmap bmp) {
    try {
      int bw = bmp.getWidth(), bh = bmp.getHeight();
      if (bw <= 0 || bh <= 0) return;
      int n = 64;
      int[] row = new int[bw];
      byte[] sig = new byte[n * n];
      double sum = 0; int dark = 0, cnt = 0;
      for (int gy = 0; gy < n; gy++) {
        int y = (int) ((long) gy * (bh - 1) / (n - 1));
        bmp.getPixels(row, 0, bw, 0, y, bw, 1);
        for (int gx = 0; gx < n; gx++) {
          int x = (int) ((long) gx * (bw - 1) / (n - 1));
          int p = row[x];
          int lum = (((p >> 16) & 255) * 299 + ((p >> 8) & 255) * 587 + (p & 255) * 114) / 1000;
          sig[gy * n + gx] = (byte) lum;
          sum += lum; if (lum < 10) dark++; cnt++;
        }
      }
      if (cnt > 0) {
        s.statAvgLum = (float) (sum / cnt);
        s.statDarkRatio = (float) dark / cnt;
        s.statSig = android.util.Base64.encodeToString(sig, android.util.Base64.NO_WRAP);
        s.statFrame = s.frames;
      }
    } catch (Throwable t) {}
  }

  // Lightweight metadata-only stats path: sample 64x64 from the held RGBA
  // Image's ByteBuffer directly (no Bitmap, no JPEG encode). Never closes s.held.
  static void ensureStats(Slot s) {
    if (s == null) return;
    if (s.statSig != null && s.statFrame == s.frames) return;
    synchronized (s.lock) {
      if (s.statSig != null && s.statFrame == s.frames) return;
      Image img = s.held;
      if (img == null) return;
      try {
        int bw = img.getWidth(), bh = img.getHeight();
        if (bw <= 0 || bh <= 0) return;
        Image.Plane pl = img.getPlanes()[0];
        ByteBuffer src = pl.getBuffer();
        ByteBuffer b = src.duplicate();
        int rs = pl.getRowStride(), ps = pl.getPixelStride();
        if (rs <= 0 || ps <= 0) return;
        int lim = b.limit();
        int n = 64;
        byte[] sig = new byte[n * n];
        double sum = 0; int dark = 0, cnt = 0;
        for (int gy = 0; gy < n; gy++) {
          int y = (int) ((long) gy * (bh - 1) / (n - 1));
          int rowBase = y * rs;
          for (int gx = 0; gx < n; gx++) {
            int x = (int) ((long) gx * (bw - 1) / (n - 1));
            int o = rowBase + x * ps;
            if (o < 0 || o + 2 >= lim) { sig[gy * n + gx] = 0; continue; }
            int r = b.get(o) & 0xFF;
            int g = b.get(o + 1) & 0xFF;
            int bl = b.get(o + 2) & 0xFF;
            int lum = (r * 299 + g * 587 + bl * 114) / 1000;
            sig[gy * n + gx] = (byte) lum;
            sum += lum; if (lum < 10) dark++; cnt++;
          }
        }
        if (cnt > 0) {
          s.statAvgLum = (float) (sum / cnt);
          s.statDarkRatio = (float) dark / cnt;
          s.statSig = android.util.Base64.encodeToString(sig, android.util.Base64.NO_WRAP);
          s.statFrame = s.frames;
        }
      } catch (Throwable t) {}
    }
  }

  static InputManager im = null;
  static Method injectMethod = null;
  static synchronized boolean initInput() {
    if (im != null) return true;
    try {
      Method getInstance = InputManager.class.getDeclaredMethod("getInstance");
      getInstance.setAccessible(true);
      im = (InputManager) getInstance.invoke(null);
      injectMethod = InputManager.class.getMethod("injectInputEvent", InputEvent.class, int.class);
      return true;
    } catch (Throwable t) { return false; }
  }

  static void setDisplayId(InputEvent ev, int displayId) {
    try { InputEvent.class.getMethod("setDisplayId", int.class).invoke(ev, displayId); } catch (Throwable t) {}
  }

  static boolean injectMotion(int displayId, int action, long downTime, long eventTime, float x, float y) {
    if (!initInput()) return false;
    try {
      MotionEvent ev = MotionEvent.obtain(downTime, eventTime, action, x, y, 0);
      try { ev.setSource(0x1002); } catch (Throwable t) {}
      setDisplayId(ev, displayId);
      Object res = injectMethod.invoke(im, ev, 0);
      ev.recycle();
      return !(res instanceof Boolean) || (Boolean) res;
    } catch (Throwable t) { return false; }
  }

  static byte[] doTap(int idx, String body) {
    Slot s = slots[idx];
    if (s == null) return "{\"ok\":false,\"error\":\"no slot\"}".getBytes();
    float x = jn(body, "x", -1), y = jn(body, "y", -1);
    if (x < 0 || y < 0) return "{\"ok\":false,\"error\":\"bad coords\"}".getBytes();
    long t = SystemClock.uptimeMillis();
    boolean ok = injectMotion(s.id, 0, t, t, x, y);
    try { Thread.sleep(70); } catch (Exception e) {}
    boolean ok2 = injectMotion(s.id, 1, t, SystemClock.uptimeMillis(), x, y);
    if (!(ok && ok2)) {
      runShClean("input -d " + s.id + " tap " + (int) x + " " + (int) y, 8000);
      return "{\"ok\":true,\"via\":\"cmd\"}".getBytes();
    }
    return "{\"ok\":true,\"via\":\"inject\"}".getBytes();
  }

  static byte[] doSwipe(int idx, String body) {
    Slot s = slots[idx];
    if (s == null) return "{\"ok\":false,\"error\":\"no slot\"}".getBytes();
    float x1 = jn(body, "x1", 0), y1 = jn(body, "y1", 0), x2 = jn(body, "x2", 0), y2 = jn(body, "y2", 0);
    long ms = jn(body, "ms", 300);
    runShClean("input -d " + s.id + " swipe " + (int)x1 + " " + (int)y1 + " " + (int)x2 + " " + (int)y2 + " " + (int)ms, 10000);
    return "{\"ok\":true,\"via\":\"cmd\"}".getBytes();
  }

  static byte[] doKey(int idx, String body) {
    Slot s = slots[idx];
    if (s == null) return "{\"ok\":false,\"error\":\"no slot\"}".getBytes();
    int code = jn(body, "code", 4);
    runShClean("input -d " + s.id + " keyevent " + code, 8000);
    return "{\"ok\":true}".getBytes();
  }

  static synchronized byte[] doLaunch(String body) {
    try {
      String pkg = js(body, "pkg");
      int i = jn(body, "slot", 0);
      int wm = jn(body, "wm", 1); // fullscreen default (freeform 0x0 black-screen quirk on ColorOS 12)
      boolean fresh = body.contains("\"fresh\":true") || body.contains("\"fresh\": true");
      if (pkg == null || pkg.length() == 0) return "{\"ok\":false,\"error\":\"pkg required\"}".getBytes();
      if ("io.github.ccch1mneyyy.dsh_app".equals(pkg) || "com.dshmobile.probe".equals(pkg)) {
        return "{\"ok\":false,\"error\":\"refused host app\"}".getBytes();
      }
      if (i < 0 || i >= slots.length) i = 0;
      Slot s = slots[i];
      int reqDpi = jn(body, "dpi", 0); if (reqDpi <= 0) reqDpi = DEFAULT_DPI;
      if (s == null) s = createSlot(i, i == 1 ? 1600 : 720, i == 1 ? 720 : 1600, reqDpi);
      if (s == null) return "{\"ok\":false,\"error\":\"no slot\"}".getBytes();

      String preTop = topResumedLine();
      if (fresh) { runShClean("am force-stop " + pkg + " >/dev/null 2>&1"); Thread.sleep(1200); }
      runShClean("settings put global force_resizable_activities 1 >/dev/null 2>&1");

      Intent it = new Intent(Intent.ACTION_MAIN);
      it.addCategory(Intent.CATEGORY_LAUNCHER);
      it.setPackage(pkg);
      android.content.pm.ResolveInfo ri = ctx.getPackageManager().resolveActivity(it, 0);
      if (ri != null && ri.activityInfo != null) it.setComponent(new ComponentName(pkg, ri.activityInfo.name));
      it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); // NO MULTIPLE_TASK: reuse single recents card
      ActivityOptions opts = ActivityOptions.makeBasic();
      try { ActivityOptions.class.getMethod("setLaunchDisplayId", int.class).invoke(opts, s.id); } catch (Throwable t) {}

      String launchLog = "";
      try {
        PendingIntent pi = PendingIntent.getActivity(ctx, s.id, it, PendingIntent.FLAG_ONE_SHOT | PendingIntent.FLAG_IMMUTABLE);
        pi.send(ctx, 0, null, null, null, null, opts.toBundle());
        pi.cancel();
        launchLog = "pendingIntent";
      } catch (Throwable t) {
        String comp = (ri != null && ri.activityInfo != null) ? pkg + "/" + ri.activityInfo.name : pkg + "/" + pkg + ".MainActivity";
        launchLog = runShClean("am start --display " + s.id + " --windowingMode " + wm + " -n " + comp).trim();
      }
      Thread.sleep(2200);
      boolean onTarget = displayHasPkg(s.id, pkg);
      String topAfter = topResumedLine();
      boolean stolenMain = !preTop.contains(pkg + "/") && topAfter.contains(pkg + "/");
      s.lastPkg = pkg;
      return ("{\"ok\":" + onTarget + ",\"slot\":" + i + ",\"displayId\":" + s.id +
        ",\"w\":" + s.w + ",\"h\":" + s.h + ",\"trusted\":" + s.trusted +
        ",\"onTargetDisplay\":" + onTarget + ",\"stoleMainForeground\":" + stolenMain +
        ",\"top\":\"" + esc(topAfter) + "\",\"log\":\"" + esc(launchLog) + "\"}").getBytes("UTF-8");
    } catch (Throwable t) {
      return ("{\"ok\":false,\"error\":\"" + esc(String.valueOf(t)) + "\"}").getBytes();
    }
  }

  // Release virtual displays and stop slot apps to free memory, while keeping the daemon alive
  // so next /launch recreates slots on demand without re-running bootstrap / android_shell.
  static synchronized byte[] doReleaseSlots() {
    try {
      java.util.HashSet<String> pkgs = new java.util.HashSet<String>();
      for (Slot s : slots) if (s != null && s.lastPkg != null && s.lastPkg.length() > 0) pkgs.add(s.lastPkg);
      for (String pkg : pkgs) {
        try { runShClean("am force-stop " + pkg, 5000); } catch (Throwable ignore) {}
        try { cleanPkgTasks(pkg); } catch (Throwable ignore) {}
      }
      for (int i = 0; i < slots.length; i++) {
        Slot s = slots[i];
        if (s == null) continue;
        try { synchronized (s.lock) { if (s.held != null) { s.held.close(); s.held = null; } s.jpeg = null; s.statFrame = -1; } } catch (Throwable ignore) {}
        try { s.vd.release(); } catch (Throwable ignore) {}
        try { s.reader.close(); } catch (Throwable ignore) {}
        slots[i] = null;
      }
      return "{\"ok\":true,\"released\":true}".getBytes("UTF-8");
    } catch (Throwable t) {
      return ("{\"ok\":false,\"error\":\"" + esc(String.valueOf(t)) + "\"}").getBytes();
    }
  }

  static byte[] doResize(String body) {
    try {
      int i = jn(body, "i", -1), w = jn(body, "width", 0), h = jn(body, "height", 0), dpi = jn(body, "dpi", 0);
      Slot s = (i >= 0 && i < slots.length) ? slots[i] : null;
      if (s == null || w <= 0 || h <= 0) return "{\"ok\":false}".getBytes();
      if (dpi <= 0) dpi = s.dpi;
      ImageReader nr = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 3);
      attach(s, nr);
      ImageReader old = s.reader;
      synchronized (s.lock) { if (s.held != null) { s.held.close(); s.held = null; } s.jpeg = null; s.statFrame = -1; }
      s.reader = nr; s.w = w; s.h = h; s.dpi = dpi;
      s.vd.setSurface(nr.getSurface());
      s.vd.resize(w, h, dpi);
      if (old != null) { Thread.sleep(200); old.close(); }
      return ("{\"ok\":true,\"width\":" + w + ",\"height\":" + h + ",\"dpi\":" + dpi + "}").getBytes();
    } catch (Throwable t) { return "{\"ok\":false}".getBytes(); }
  }

  static String esc(String s) { return s == null ? "" : s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", ""); }
  static String js(String b, String k) {
    try { java.util.regex.Matcher m = java.util.regex.Pattern.compile("\"" + k + "\"\\s*:\\s*\"([^\"]*)\"").matcher(b); return m.find() ? m.group(1) : null; } catch (Throwable t) { return null; }
  }
  static int jn(String b, String k, int def) {
    try { java.util.regex.Matcher m = java.util.regex.Pattern.compile("\"" + k + "\"\\s*:\\s*(-?[0-9]+)").matcher(b); return m.find() ? Integer.parseInt(m.group(1)) : def; } catch (Throwable t) { return def; }
  }

  static String listJson() {
    StringBuilder b = new StringBuilder("[");
    for (int i = 0; i < slots.length; i++) {
      Slot s = slots[i]; if (s == null) continue;
      if (b.length() > 1) b.append(",");
      b.append("{\"i\":").append(i).append(",\"displayId\":").append(s.id).append(",\"width\":").append(s.w)
       .append(",\"height\":").append(s.h).append(",\"dpi\":").append(s.dpi).append(",\"frames\":").append(s.frames)
       .append(",\"flags\":").append(s.flags).append(",\"trusted\":").append(s.trusted).append("}");
    }
    return b.append("]").toString();
  }

  static void serve() {
    new Thread(new Runnable() { public void run() {
      try {
        ServerSocket ss = new ServerSocket(PORT, 32, InetAddress.getByName("127.0.0.1"));
        System.out.println("READY 127.0.0.1:" + PORT);
        System.out.flush();
        while (true) {
          final Socket sock = ss.accept();
          Thread t = new Thread(new Runnable() { public void run() { handleConn(sock); } });
          t.setDaemon(true);
          t.start();
        }
      } catch (Throwable t) { System.out.println("SERVE_ERR " + t); System.out.flush(); }
    } }).start();
  }

  static void handleConn(Socket sock) {
    try {
      sock.setSoTimeout(45000);
      InputStream in = sock.getInputStream();
      ByteArrayOutputStream headBuf = new ByteArrayOutputStream();
      int b, state = 0;
      while ((b = in.read()) >= 0 && headBuf.size() < 16384) {
        headBuf.write(b);
        if (b == '\r') { state = (state == 0 || state == 2) ? state + 1 : 1; }
        else if (b == '\n') { state = (state == 1 || state == 3) ? state + 1 : 1; if (state == 4) break; }
        else state = 0;
      }
      String headers = headBuf.toString("UTF-8");
      String[] lines = headers.split("\r\n");
      String[] first = lines[0].split(" ");
      String method = first[0], path = first.length > 1 ? first[1] : "/";
      int clen = 0; String tok = null;
      for (String l : lines) {
        String low = l.toLowerCase();
        if (low.startsWith("content-length:")) clen = Integer.parseInt(l.substring(15).trim());
        if (low.startsWith("x-token:")) tok = l.substring(8).trim();
      }
      byte[] bodyBytes = new byte[Math.min(Math.max(clen, 0), 1048576)];
      int off = 0;
      while (off < bodyBytes.length) { int r = in.read(bodyBytes, off, bodyBytes.length - off); if (r < 0) break; off += r; }
      String body = new String(bodyBytes, 0, off, "UTF-8");
      byte[] out; String ct = "application/json; charset=utf-8"; int code = 200;
      String respHeaders = "";

      if (path.startsWith("/health")) {
        out = ("{\"ok\":true,\"uid\":" + android.os.Process.myUid() + ",\"port\":" + PORT + ",\"version\":7,\"epoch\":" + EPOCH + "}").getBytes("UTF-8");
      } else if (TOKEN.length() > 0 && !TOKEN.equals(tok)) {
        out = "{\"ok\":false,\"error\":\"unauthorized\"}".getBytes(); code = 403;
      } else if (path.startsWith("/list")) {
        out = listJson().getBytes("UTF-8");
      } else if (path.startsWith("/launch") && "POST".equals(method)) {
        out = doLaunch(body);
      } else if (path.startsWith("/resize") && "POST".equals(method)) {
        out = doResize(body);
      } else if (path.startsWith("/exec") && "POST".equals(method)) {
        // Body = plain shell command string (UTF-8) OR {"cmd":"..."}
        String cmd = body.startsWith("{") ? js(body, "cmd") : body;
        String res = runShClean(cmd == null ? "" : cmd, 25000);
        out = ("{\"ok\":true,\"output\":\"" + esc(res) + "\"}").getBytes("UTF-8");
      } else if (path.startsWith("/release-slots") && "POST".equals(method)) {
        out = doReleaseSlots();
      } else if (path.startsWith("/clean") && "POST".equals(method)) {
        String pkg = js(body, "pkg");
        if (pkg != null) cleanPkgTasks(pkg);
        out = "{\"ok\":true}".getBytes();
      } else if (path.startsWith("/stop") && "POST".equals(method)) {
        java.util.HashSet<String> pkgs = new java.util.HashSet<String>();
        for (Slot s : slots) { if (s != null && s.lastPkg != null && s.lastPkg.length() > 0) pkgs.add(s.lastPkg); }
        for (String pkg : pkgs) { runShClean("am force-stop " + pkg, 5000); cleanPkgTasks(pkg); }
        Thread.sleep(600);
        out = "{\"ok\":true}".getBytes();
        writeResp(sock, code, ct, out);
        for (Slot s : slots) if (s != null) try { s.vd.release(); s.reader.close(); } catch (Throwable ignore) {}
        System.exit(0); return;
      } else {
        int slash2 = path.indexOf('/', 1);
        if (path.startsWith("/") && path.length() > 1 && Character.isDigit(path.charAt(1))) {
          int idx = slash2 < 0 ? Integer.parseInt(path.substring(1)) : Integer.parseInt(path.substring(1, slash2));
          String sub = slash2 < 0 ? "" : path.substring(slash2);
          Slot s = (idx >= 0 && idx < slots.length) ? slots[idx] : null;
          if (s == null) { out = "{\"ok\":false,\"error\":\"no slot\"}".getBytes(); code = 404; }
          else if (sub.startsWith("/info")) {
            out = ("{\"i\":" + idx + ",\"displayId\":" + s.id + ",\"width\":" + s.w + ",\"height\":" + s.h +
                   ",\"dpi\":" + s.dpi + ",\"frames\":" + s.frames + ",\"trusted\":" + s.trusted +
                   ",\"lastPkg\":\"" + esc(s.lastPkg) + "\",\"topTask\":\"" + esc(slotTopTask(idx, s)) + "\",\"mainTop\":\"" + esc(topResumedLine()) + "\"}").getBytes("UTF-8");
          } else if (sub.startsWith("/frame")) {
            int maxW = 0; int qi = sub.indexOf("w=");
            if (qi >= 0) { try { maxW = Integer.parseInt(sub.substring(qi + 2).replaceAll("[^0-9].*$", "")); } catch (Throwable t) {} }
            int quality = 72; int qq = sub.indexOf("q=");
            if (qq >= 0) { try { quality = Integer.parseInt(sub.substring(qq + 2).replaceAll("[^0-9].*$", "")); } catch (Throwable t) {} }
            if (quality < 20) quality = 20; if (quality > 95) quality = 95;
            // Optional: wait until a frame newer than "after" arrives (avoids reading the pre-tap frame).
            int after = -1; int ai = sub.indexOf("after=");
            if (ai >= 0) { try { after = Integer.parseInt(sub.substring(ai + 6).replaceAll("[^0-9].*$", "")); } catch (Throwable t) {} }
            int waitMs = 1200; int wi = sub.indexOf("wait=");
            if (wi >= 0) { try { waitMs = Integer.parseInt(sub.substring(wi + 5).replaceAll("[^0-9].*$", "")); } catch (Throwable t) {} }
            if (waitMs < 0) waitMs = 0; if (waitMs > 5000) waitMs = 5000;
            if (after >= 0 && s.frames <= after && waitMs > 0) {
              long deadline = SystemClock.uptimeMillis() + waitMs;
              while (s.frames <= after && SystemClock.uptimeMillis() < deadline) {
                try { Thread.sleep(16); } catch (InterruptedException ie) { break; }
              }
            }
            int meta = 0; int mi = sub.indexOf("meta=");
            if (mi >= 0) { try { meta = Integer.parseInt(sub.substring(mi + 5).replaceAll("[^0-9].*$", "")); } catch (Throwable t) {} }
            if (meta == 1) {
              ensureStats(s);
              synchronized (s.lock) {
                Image im = s.held;
                if (im == null || s.statSig == null || s.statSig.length() == 0) {
                  out = "{\"ok\":false,\"error\":\"no-frame-yet\"}".getBytes("UTF-8");
                } else {
                  int iw = im.getWidth(), ih = im.getHeight();
                  int ow = iw, oh = ih;
                  if (maxW > 0 && ow > maxW) { oh = (int) ((long) oh * maxW / ow); ow = maxW; }
                  out = ("{\"ok\":true,\"frames\":" + s.frames + ",\"statFrame\":" + s.statFrame +
                    ",\"w\":" + ow + ",\"h\":" + oh + ",\"avgLum\":" + s.statAvgLum +
                    ",\"darkRatio\":" + s.statDarkRatio + ",\"sig\":\"" + s.statSig + "\"}").getBytes("UTF-8");
                }
              }
            } else {
              byte[] j = jpeg(s, maxW, quality);
              if (j == null) { out = "{\"ok\":false,\"error\":\"no-frame-yet\"}".getBytes(); }
              else {
                out = j; ct = "image/jpeg";
                respHeaders = "X-Frames: " + s.frames + "\r\n" +
                  "X-Stat-Frame: " + s.statFrame + "\r\n" +
                  "X-Avg-Lum: " + s.statAvgLum + "\r\n" +
                  "X-Dark-Ratio: " + s.statDarkRatio + "\r\n" +
                  "X-Stat-Sig: " + (s.statSig == null ? "" : s.statSig) + "\r\n" +
                  "X-Frame-Width: " + maxW + "\r\n";
              }
            }
          } else if (sub.startsWith("/tap") && "POST".equals(method)) {
            out = doTap(idx, body);
          } else if (sub.startsWith("/swipe") && "POST".equals(method)) {
            out = doSwipe(idx, body);
          } else if (sub.startsWith("/key") && "POST".equals(method)) {
            out = doKey(idx, body);
          } else { out = "unknown".getBytes(); code = 404; }
        } else { out = "unknown".getBytes(); code = 404; }
      }
      writeResp(sock, code, ct, out, respHeaders);
    } catch (Throwable t) {
      try { sock.getOutputStream().write("{\"ok\":false}".getBytes()); sock.getOutputStream().flush(); } catch (Throwable t2) {}
    } finally { try { sock.close(); } catch (Throwable t) {} }
  }

  static void writeResp(Socket sock, int code, String ct, byte[] out) throws IOException {
    writeResp(sock, code, ct, out, "");
  }

  static void writeResp(Socket sock, int code, String ct, byte[] out, String extraHeaders) throws IOException {
    OutputStream o = sock.getOutputStream();
    o.write(("HTTP/1.1 " + code + " OK\r\nContent-Type: " + ct + "\r\n" + (extraHeaders == null ? "" : extraHeaders) +
      "Content-Length: " + out.length + "\r\nConnection: close\r\n\r\n").getBytes("UTF-8"));
    o.write(out); o.flush();
  }

  public static void main(String[] args) throws Exception {
    if (args.length > 0) PORT = Integer.parseInt(args[0]);
    if (args.length > 1) TOKEN = args[1];
    System.out.println("BOOT uid=" + android.os.Process.myUid() + " port=" + PORT + " v6");
    System.out.flush();
    Looper.prepareMainLooper();
    ctx = shellContext();
    ht = new HandlerThread("vs12"); ht.start();
    createSlot(0, 720, 1600, DEFAULT_DPI);
    createSlot(1, 1600, 720, DEFAULT_DPI);
    serve();
    Looper.loop();
  }
}
