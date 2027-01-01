package dsh;

import android.app.UiAutomation;
import android.content.Context;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.HandlerThread;
import android.os.Looper;
import android.util.SparseArray;
import android.view.accessibility.AccessibilityNodeInfo;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Standalone shell-uid UI tree reader + direct accessibility actor for a specific displayId.
 * Modes:
 *  -d <displayId>           print JSON array of visible/clickable nodes and exit (legacy one-shot)
 *  -s <port> <tok>          loopback HTTP server (bounded worker pool; UiAutomation access serialized):
 *                             GET  /health                 -> {ok, service:"UiDump", version:8, epoch:<ms>}
 *                             GET  /<displayId>            -> legacy bare JSON array
 *                             GET  /nodes/<displayId>[?known=<ver>]
 *                                                          -> {ok, displayId, version, truncated, displayIds, nodes:[...]}
 *                                                             (or {ok, displayId, version, notModified:true, truncated, nodes:[]})
 *                             POST /op  (JSON body)        -> direct a11y action:
 *                               {op:"click"|"setText"|"scrollTo"|"query", displayId, text, exact, index, value}
 */
public class UiDump {
  static UiAutomation ua;
  static HandlerThread ht;
  static Context ctx;
  static String token = "";
  static final Object lock = new Object(); // serializes all UiAutomation access
  static final int VERSION = 9;
  static final long EPOCH = System.currentTimeMillis(); // process start time (ms since epoch)
  static final int MAX_JSON_NODES = 1500;
  static final int MAX_ITEMS = 2000;
  static final int MAX_ITEMS_DEPTH = 40;
  static final int SOCKET_TIMEOUT_MS = 20000;

  // Node snapshot cache/version state. All fields below are read/written only while holding lock.
  static long nodeVersion = 1;
  static final int MAX_SNAPSHOTS = 16;
  static class Snapshot {
    String json; long version; boolean truncated; String pkg; long touchedAt;
    Snapshot(String j, long v, boolean t, String p) { json = j; version = v; truncated = t; pkg = p; touchedAt = System.currentTimeMillis(); }
  }
  static final java.util.LinkedHashMap<Integer, Snapshot> snapshots = new java.util.LinkedHashMap<Integer, Snapshot>();

  static void connectOnce() throws Exception {
    ht = new HandlerThread("uidump");
    ht.start();
    Class<?> uacCls = Class.forName("android.app.UiAutomationConnection");
    Object conn = uacCls.getDeclaredConstructor().newInstance();
    Class<?> iConnCls = Class.forName("android.app.IUiAutomationConnection");
    Constructor<UiAutomation> ctor;
    try {
      ctor = UiAutomation.class.getConstructor(Looper.class, iConnCls);
    } catch (NoSuchMethodException nsme) {
      ctor = UiAutomation.class.getDeclaredConstructor(Looper.class, iConnCls);
      ctor.setAccessible(true);
    }
    ua = ctor.newInstance(ht.getLooper(), conn);
    // Official flow: pre-build service info with FLAG_RETRIEVE_INTERACTIVE_WINDOWS(0x40) via serviceInfo setter inside UiAutomation?
    // connectWithTimeout copies its own flags into AccessibilityServiceInfo.flags via updateServiceInfo, so pass 0x40 directly to connect(flags)!
    try { ua.getClass().getMethod("connect", int.class).invoke(ua, 0); }
    catch (Throwable t) { System.err.println("connect err: " + t); }
    try {
      Object info = ua.getServiceInfo();
      java.lang.reflect.Field f = info.getClass().getField("flags");
      f.setInt(info, f.getInt(info) | 0x40 | 1);
      ua.getClass().getMethod("setServiceInfo", info.getClass()).invoke(ua, info);
    } catch (Throwable t) { System.err.println("setServiceInfo err: " + t); }
    // Wait asynchronously for window list to become non-empty.
    Method wm = ua.getClass().getMethod("getWindowsOnAllDisplays");
    long deadline = System.currentTimeMillis() + 3500;
    while (System.currentTimeMillis() < deadline) {
      try {
        SparseArray<?> sp = (SparseArray<?>) wm.invoke(ua);
        if (sp.size() > 0) {
          Thread.sleep(200);
          return;
        }
      } catch (Throwable ignore) {}
      Thread.sleep(150);
    }
  }

  static void ensureConnected() throws Exception {
    if (ua == null) connectOnce();
    // Probe connection health by reading windows; reconnect once on failure.
    try {
      Method m = ua.getClass().getMethod("getWindowsOnAllDisplays");
      m.invoke(ua);
    } catch (Throwable t) {
      disconnectQuietly();
      connectOnce();
    }
  }

  static void disconnectQuietly() {
    try { if (ua != null) ua.getClass().getMethod("disconnect").invoke(ua); } catch (Throwable ignore) {}
    try { if (ht != null) ht.quitSafely(); } catch (Throwable ignore) {}
    ua = null;
    ht = null;
  }

  static boolean verifyText(AccessibilityNodeInfo node, String value, String[] afterHolder) throws InterruptedException {
    boolean verified = false;
    String after = "";
    final long[] verifyDelays = {120L, 250L, 350L, 350L};
    for (int vr = 0; vr < 4; vr++) {
      Thread.sleep(verifyDelays[vr]);
      try { node.getClass().getMethod("refresh").invoke(node); } catch (Throwable ignore) {}
      CharSequence afterCs = null;
      try { afterCs = node.getText(); } catch (Throwable ignore) {}
      after = afterCs == null ? "" : afterCs.toString();
      if (after.equals(value) || (value.length() > 0 && after.contains(value))) { verified = true; break; }
    }
    afterHolder[0] = after;
    return verified;
  }

  static String esc(String s) {
    if (s == null) return "";
    StringBuilder b = new StringBuilder();
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c == '"' || c == '\\') b.append('\\').append(c);
      else if (c == '\n') b.append("\\n");
      else if (c == '\r') { }
      else if (c >= 32) b.append(c);
    }
    return b.toString();
  }

  /**
   * Serialize visible nodes into out (JSON array body without brackets).
   * count[0] counts nodes already emitted; truncated[0] is set when a node that
   * would be emitted is skipped because the MAX_JSON_NODES cap was reached.
   * Note: n is NOT recycled here; the caller (dumpDisplay / parent loop) owns recycling.
   */
  static String shortCls(CharSequence cls) {
    if (cls == null) return "";
    String c = cls.toString();
    int dot = c.lastIndexOf('.');
    return dot >= 0 ? c.substring(dot + 1) : c;
  }

  static String shortId(CharSequence id) {
    if (id == null) return "";
    String c = id.toString();
    int slash = c.lastIndexOf('/');
    return slash >= 0 ? c.substring(slash + 1) : c;
  }

  static String pkgOfRoots(List<AccessibilityNodeInfo> roots) {
    for (AccessibilityNodeInfo r : roots) {
      if (r == null) continue;
      try {
        CharSequence p = r.getPackageName();
        if (p != null && p.length() > 0) return p.toString();
      } catch (Throwable ignore) {}
    }
    return "";
  }

  static void collectJson(AccessibilityNodeInfo n, StringBuilder out, int[] count, boolean[] truncated) {
    if (n == null || truncated[0]) return;
    try {
      CharSequence textCs = n.getText();
      CharSequence descCs = n.getContentDescription();
      String text = textCs == null ? "" : textCs.toString().trim().replaceAll("\\s+", " ");
      String desc = descCs == null ? "" : descCs.toString().trim().replaceAll("\\s+", " ");
      boolean clickable = n.isClickable();
      boolean enabled = n.isEnabled();
      boolean editable = n.isEditable();
      boolean scrollable = false;
      try { scrollable = n.isScrollable(); } catch (Throwable ignore) {}
      Rect r = new Rect();
      n.getBoundsInScreen(r);
      boolean hasLabel = text.length() > 0 || desc.length() > 0;
      boolean want = (hasLabel || clickable || editable || scrollable) && r.width() > 0 && r.height() > 0;
      if (want) {
        if (count[0] >= MAX_JSON_NODES) { truncated[0] = true; return; }
        if (out.length() > 1) out.append(',');
        out.append('{');
        boolean first = true;
        if (text.length() > 0) {
          out.append("\"t\":\"").append(esc(text.length() > 60 ? text.substring(0, 60) : text)).append('\"');
          first = false;
        }
        if (desc.length() > 0 && !desc.equals(text)) {
          if (!first) out.append(',');
          out.append("\"d\":\"").append(esc(desc.length() > 50 ? desc.substring(0, 50) : desc)).append('\"');
          first = false;
        }
        String id = shortId(n.getViewIdResourceName());
        if (id.length() > 0 && !id.startsWith("android:id/")) {
          if (!first) out.append(',');
          out.append("\"id\":\"").append(esc(id.length() > 28 ? id.substring(0, 28) : id)).append('\"');
          first = false;
        }
        if (!first) out.append(',');
        out.append("\"cls\":\"").append(esc(shortCls(n.getClassName()))).append('\"');
        if (clickable) out.append(",\"c\":true");
        if (!enabled) out.append(",\"e\":false");
        if (editable) out.append(",\"ed\":true");
        if (scrollable) out.append(",\"sc\":true");
        if (n.isCheckable()) out.append(",\"ck\":").append(n.isChecked() ? "true" : "false");
        if (n.isSelected()) out.append(",\"sel\":true");
        out.append(",\"l\":").append(r.left).append(",\"tp\":").append(r.top)
           .append(",\"r\":").append(r.right).append(",\"b\":").append(r.bottom)
           .append(",\"cx\":").append(r.centerX()).append(",\"cy\":").append(r.centerY())
           .append('}');
        count[0]++;
      }
      if (truncated[0]) return;
      int cc = n.getChildCount();
      for (int i = 0; i < cc; i++) {
        if (truncated[0]) break;
        AccessibilityNodeInfo child = null;
        try { child = n.getChild(i); collectJson(child, out, count, truncated); }
        catch (Throwable ignore) {}
        finally { if (child != null) try { child.recycle(); } catch (Throwable ignore) {} }
      }
    } catch (Throwable ignore) {}
  }

  /**
   * Collect root nodes for a displayId. When collectedDisplays is non-null, the
   * displayId is appended once per actually-resolved window bucket (sparse.get
   * returned a List), so callers can report the real traversal scope.
   */
  static List<AccessibilityNodeInfo> rootsForDisplay(int displayId, List<Integer> collectedDisplays) {
    List<AccessibilityNodeInfo> roots = new ArrayList<AccessibilityNodeInfo>();
    try {
      Method m = ua.getClass().getMethod("getWindowsOnAllDisplays");
      Object sparseObj = m.invoke(ua);
      SparseArray<?> sparse = (SparseArray<?>) sparseObj;
      Object listObj = sparse.get(displayId);
      if (listObj instanceof List) {
        if (collectedDisplays != null) collectedDisplays.add(displayId);
        List<?> wins = (List<?>) listObj;
        for (int i = wins.size() - 1; i >= 0; i--) {
          Object w = wins.get(i);
          if (w == null) continue;
          AccessibilityNodeInfo root = (AccessibilityNodeInfo) w.getClass().getMethod("getRoot").invoke(w);
          if (root != null) roots.add(root);
        }
      }
    } catch (Throwable ignore) {}
    return roots;
  }

  static class DumpResult {
    String json;
    boolean truncated;
    List<Integer> displayIds;
    String pkg;
  }

  /**
   * Dump one display's visible node tree.
   * displayIds is the list of displayId keys actually iterated by rootsForDisplay;
   * rootsForDisplay filters strictly by the requested displayId, so the result is
   * normally [displayId] (or empty when no window bucket existed, in which case the
   * requested displayId is echoed so callers always have a concrete list).
   */
  static DumpResult dumpDisplay(int displayId) throws Exception {
    ensureConnected();
    DumpResult res = new DumpResult();
    StringBuilder out = new StringBuilder("[");
    int[] count = {0};
    boolean[] truncated = {false};
    List<Integer> displayIds = new ArrayList<Integer>();
    List<AccessibilityNodeInfo> roots = rootsForDisplay(displayId, displayIds);
    String pkg = pkgOfRoots(roots);
    try {
      for (int i = 0; i < roots.size(); i++) {
        if (truncated[0]) break;
        collectJson(roots.get(i), out, count, truncated);
      }
    } finally {
      for (int i = 0; i < roots.size(); i++) {
        try { roots.get(i).recycle(); } catch (Throwable ignore) {}
      }
    }
    out.append(']');
    res.json = out.toString();

    res.truncated = truncated[0];
    if (displayIds.size() == 0) displayIds.add(displayId);
    res.displayIds = displayIds;
    return res;
  }

  // Flat node wrapper for safe in-memory selection & action before recycle.
  static class Item {
    AccessibilityNodeInfo node; // owned, recycled by caller list cleanup
    String text, desc;
    boolean clickable, editable, enabled, scrollable;
    Rect rect;
    Item(AccessibilityNodeInfo n, String t, String d) {
      node = n; text = t; desc = d;
      clickable = n.isClickable(); editable = n.isEditable(); enabled = n.isEnabled(); scrollable = n.isScrollable();
      rect = new Rect(); n.getBoundsInScreen(rect);
    }
    long area() { return Math.max(1L, (long)(rect.right - rect.left) * (rect.bottom - rect.top)); }
    String label() { return text.length() > 0 ? text : desc; }
  }

  /**
   * Flatten a node tree into actionable items. Only nodes that carry a label, are
   * clickable/editable/scrollable, and have a non-empty on-screen rect are kept;
   * pure decorative containers are dropped (they never match() nor serve as a
   * smallest-enclosing-ancestor target). truncated[0] is set if MAX_ITEMS is hit.
   * n is NOT recycled here; the caller (fetchItems / parent loop) owns recycling.
   */
  static void collectItems(AccessibilityNodeInfo n, List<Item> all, int depth, boolean[] truncated) {
    if (n == null || depth > MAX_ITEMS_DEPTH || truncated[0]) return;
    AccessibilityNodeInfo selfCopy = null;
    boolean added = false;
    try {
      CharSequence tcs = n.getText(), dcs = n.getContentDescription();
      String t = tcs == null ? "" : tcs.toString().trim();
      String d = dcs == null ? "" : dcs.toString().trim();
      Rect r = new Rect();
      try { n.getBoundsInScreen(r); } catch (Throwable ignore) {}
      boolean clickable = false, editable = false, scrollable = false;
      try { clickable = n.isClickable(); } catch (Throwable ignore) {}
      try { editable = n.isEditable(); } catch (Throwable ignore) {}
      try { scrollable = n.isScrollable(); } catch (Throwable ignore) {}
      boolean hasLabel = t.length() > 0 || d.length() > 0;
      boolean want = (hasLabel || clickable || editable || scrollable)
          && r.width() > 0 && r.height() > 0;
      if (want) {
        if (all.size() >= MAX_ITEMS) {
          truncated[0] = true;
          return;
        }
        selfCopy = AccessibilityNodeInfo.obtain(n);
        all.add(new Item(selfCopy, t, d));
        added = true;
      }
      int cc = n.getChildCount();
      for (int i = 0; i < cc; i++) {
        if (truncated[0]) break;
        AccessibilityNodeInfo ch = null;
        try { ch = n.getChild(i); collectItems(ch, all, depth + 1, truncated); }
        catch (Throwable ignore) {}
        finally { if (ch != null) try { ch.recycle(); } catch (Throwable ignore) {} }
      }
    } catch (Throwable ignore) {
      if (!added && selfCopy != null) try { selfCopy.recycle(); } catch (Throwable ignore2) {}
    }
  }

  static void recycleAll(List<Item> all) {
    for (Item it : all) { try { it.node.recycle(); } catch (Throwable ignore) {} }
  }

  static String labelOfOriginal(List<Item> all, String text, boolean exact, int index, Item target) {
    if (text.trim().length() == 0) return target.label();
    List<Item> cand = new ArrayList<Item>();
    String query = text.trim().toLowerCase(Locale.US);
    for (Item it : all) if (it.label().length() > 0 && matches(it, query, exact)) cand.add(it);
    if (cand.size() == 0) return target.label();
    int i = index < 0 ? 0 : (index < cand.size() ? index : cand.size() - 1);
    // Return best matched original text (prefer exact) rather than container's empty label
    Item best = null;
    for (Item it : cand) if (it.text.toLowerCase(Locale.US).equals(query)) { best = it; break; }
    if (best == null) best = cand.get(i);
    return best.label().length() > 0 ? best.label() : text;
  }

  /** Fetch actionable items plus a truncation flag holder. */
  static List<Item> fetchItems(int displayId, boolean[] truncatedOut) throws Exception {
    ensureConnected();
    List<Item> all = new ArrayList<Item>();
    boolean[] truncated = {false};
    List<AccessibilityNodeInfo> roots = rootsForDisplay(displayId, null);
    try {
      for (int i = 0; i < roots.size(); i++) {
        if (truncated[0]) break;
        collectItems(roots.get(i), all, 0, truncated);
      }
    } finally {
      for (int i = 0; i < roots.size(); i++) {
        try { roots.get(i).recycle(); } catch (Throwable ignore) {}
      }
    }
    if (truncatedOut != null && truncatedOut.length > 0) truncatedOut[0] = truncated[0];
    return all;
  }

  static boolean matches(Item it, String q, boolean exact) {
    if (!it.enabled || it.rect.width() <= 0 || it.rect.height() <= 0) return false;
    String ql = q.toLowerCase(Locale.US);
    String tl = it.text.toLowerCase(Locale.US), dl = it.desc.toLowerCase(Locale.US);
    if (exact) return tl.equals(ql) || dl.equals(ql);
    return tl.contains(ql) || dl.contains(ql);
  }

  static Item pickTarget(List<Item> all, String text, boolean exact, int index, boolean forTextInput) {
    final String query = text.trim().toLowerCase(Locale.US);
    if (query.length() == 0) {
      if (forTextInput) {
        for (Item it : all) if (it.editable && it.enabled && it.rect.width() > 0 && it.rect.height() > 0) return it;
      }
      return null;
    }
    List<Item> cand = new ArrayList<Item>();
    for (Item it : all) {
      if (it.label().length() == 0) continue;
      if (matches(it, query, exact)) cand.add(it);
    }
    if (cand.size() == 0) return null;
    final boolean ti = forTextInput;
    java.util.Collections.sort(cand, new java.util.Comparator<Item>() {
      public int compare(Item a, Item b) {
        boolean ae = a.text.toLowerCase(Locale.US).equals(query) || a.desc.toLowerCase(Locale.US).equals(query);
        boolean be = b.text.toLowerCase(Locale.US).equals(query) || b.desc.toLowerCase(Locale.US).equals(query);
        if (ae != be) return ae ? -1 : 1;
        if (ti && a.editable != b.editable) return a.editable ? -1 : 1;
        if (a.clickable != b.clickable) return a.clickable ? -1 : 1;
        long ar = a.area(), br = b.area();
        return ar < br ? -1 : (ar > br ? 1 : 0);
      }
    });
    if (index < 0) index = 0;
    if (index >= cand.size()) index = cand.size() - 1;
    Item best = cand.get(index);
    if (ti && best.editable) return best;
    // Find smallest enclosing clickable ancestor for click (or editable for text input).
    Item smallest = null;
    for (Item n : all) {
      if (ti ? !n.editable : (!n.clickable || !n.enabled)) continue;
      if (n.rect.left <= best.rect.centerX() && n.rect.top <= best.rect.centerY()
          && n.rect.right >= best.rect.centerX() && n.rect.bottom >= best.rect.centerY()) {
        if (smallest == null || n.area() < smallest.area()) smallest = n;
      }
    }
    if (smallest != null) return smallest;
    // For text input, fallback to closest editable node in the window if label isn't adjacent.
    if (ti) {
      Item nearest = null; long nd = Long.MAX_VALUE;
      for (Item n : all) {
        if (!n.editable || !n.enabled || n.rect.width() <= 0) continue;
        long dx = n.rect.centerX() - best.rect.centerX(), dy = n.rect.centerY() - best.rect.centerY();
        long d2 = dx * dx + dy * dy;
        if (d2 < nd) { nd = d2; nearest = n; }
      }
      if (nearest != null) return nearest;
    }
    return best;
  }

  static String visibleLabelsJson(List<Item> all, int limit) {
    StringBuilder sb = new StringBuilder("[");
    int n = 0;
    for (Item it : all) {
      if (it.label().length() == 0) continue;
      if (n >= limit) break;
      if (n > 0) sb.append(',');
      sb.append('"').append(esc(it.label().length() > 40 ? it.label().substring(0, 40) : it.label())).append('"');
      n++;
    }
    return sb.append(']').toString();
  }

  /** Invalidate cached node snapshot so the next /nodes/<did> cannot return notModified. */
  static void bumpNodeVersionLocked(int displayId) {
    Snapshot prev = snapshots.remove(displayId);
    if (prev != null) {
      snapshots.put(displayId, new Snapshot(null, nodeVersion++, prev.truncated, prev.pkg));
    }
  }

  static String handleOp(String body) {
    try {
      String op = jsonStr(body, "op");
      boolean[] mutated = {false};
      String res;
      synchronized (lock) {
        res = handleOpLocked(body, op, mutated);
        // Any non-"query" op may have mutated the UI: bump version inside the same lock
        // so the next /nodes/<did> cannot return notModified on stale data.
        if (mutated[0]) {
        int did = (int) jsonLong(body, "displayId", 0);
        bumpNodeVersionLocked(did);
      }
      }
      return res;
    } catch (Throwable t) {
      return "{\"ok\":false,\"error\":\"" + esc(String.valueOf(t)) + "\"}";
    }
  }

  static String handleOpLocked(String body, String op, boolean[] mutated) {
    try {
      int displayId = (int) jsonLong(body, "displayId", 0);
      String text = jsonStr(body, "text");
      boolean exact = jsonBool(body, "exact");
      int index = (int) jsonLong(body, "index", 0);
      String value = jsonStr(body, "value");
      if (text == null) text = "";
      if (value == null) value = "";
      if (displayId <= 0) {
        return "{\"ok\":false,\"error\":\"非法 displayId（必须为副屏 > 0，拒绝操作主屏）\",\"displayId\":" + displayId + "}";
      }
      mutated[0] = !"query".equals(op) && !"waitText".equals(op);

      {
        if ("query".equals(op)) {
          boolean[] trunc = {false};
          List<Item> all = fetchItems(displayId, trunc);
          try {
            return "{\"ok\":true,\"nodesCount\":" + all.size() + ",\"visibleLabels\":" + visibleLabelsJson(all, 20)
                + ",\"truncated\":" + trunc[0] + "}";
          } finally { recycleAll(all); }
        }

        if ("scrollTo".equals(op)) {
          boolean opTruncated = false;
          for (int round = 0; round < 10; round++) {
            boolean[] trunc = {false};
            List<Item> all = fetchItems(displayId, trunc);
            if (trunc[0]) opTruncated = true;
            try {
              Item t = pickTarget(all, text, exact, index, false);
              if (t != null) {
                return "{\"ok\":true,\"found\":true,\"round\":" + round + ",\"label\":\"" + esc(t.label()) + "\",\"bounds\":["
                    + t.rect.left + "," + t.rect.top + "," + t.rect.right + "," + t.rect.bottom
                    + "],\"truncated\":" + opTruncated + "}";
              }
              if (round == 9) {
                return "{\"ok\":false,\"found\":false,\"error\":\"滚到底仍未找到「" + esc(text) + "」\",\"visibleLabels\":"
                    + visibleLabelsJson(all, 15) + ",\"truncated\":" + opTruncated + "}";
              }
              // Find biggest enabled scrollable container and scroll forward.
              // Prefer scrollable container with largest area but bounded (not full-screen wrapper if nested RecyclerView exists)
              Item sc = null;
              int screenH = 2400, screenW = 1080;
              for (Item it : all) { screenW = Math.max(screenW, it.rect.right); screenH = Math.max(screenH, it.rect.bottom); }
              long maxReasonable = (long) screenW * (long) screenH * 2L / 3L;
              for (Item it : all) {
                if (it.scrollable && it.enabled && it.rect.width() > screenW / 4) {
                  if (sc == null || (it.area() <= maxReasonable && sc.area() > maxReasonable) || (it.area() > sc.area() && it.area() <= maxReasonable)) sc = it;
                }
              }
              if (sc == null) {
                return "{\"ok\":false,\"found\":false,\"fallbackSwipe\":true,\"error\":\"当前页无标准滚动容器\",\"truncated\":" + opTruncated + "}";
              }
              AccessibilityNodeInfo scrollNode = AccessibilityNodeInfo.obtain(sc.node);
              boolean sr = false;
              try { sr = scrollNode.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD); } catch (Throwable ignore) {}
              try { scrollNode.recycle(); } catch (Throwable ignore) {}
              if (!sr && round >= 1) {
                return "{\"ok\":false,\"found\":false,\"fallbackSwipe\":true,\"error\":\"节点滚动无效\",\"truncated\":" + opTruncated + "}";
              }
            } finally { recycleAll(all); }
            Thread.sleep(400);
          }
          return "{\"ok\":false,\"found\":false,\"error\":\"scrollTo exhausted\",\"truncated\":" + opTruncated + "}";
        }

        if ("back".equals(op)) {
          List<Item> items = fetchItems(displayId, null);
          try {
            Item backBtn = null;
            String[] words = {"转到上一层级", "向上导航", "返回", "Navigate up", "Back", "关闭", "取消"};
            for (Item it : items) {
              if (!it.clickable || !it.enabled) continue;
              for (String w : words) {
                if (it.desc.equals(w) || it.text.equals(w) || (it.desc.contains("返回") && it.rect.top < 350)) { backBtn = it; break; }
              }
              if (backBtn != null) break;
            }
            if (backBtn == null) {
              for (Item it : items) {
                if (it.clickable && it.enabled && it.rect.top < 260 && it.rect.left < 160 && it.rect.centerY() > 0) {
                  backBtn = it; break;
                }
              }
            }
            if (backBtn != null) {
              boolean acted = backBtn.node.performAction(AccessibilityNodeInfo.ACTION_CLICK);
              return "{\"ok\":true,\"method\":\"a11y-back\",\"actionResult\":" + acted + ",\"displayXY\":[" + backBtn.rect.centerX() + "," + backBtn.rect.centerY() + "]}";
            }
            return "{\"ok\":false,\"needCornerTap\":true,\"error\":\"未找到副屏返回按钮\",\"visibleLabels\":" + visibleLabelsJson(items, 12) + "}";
          } finally { recycleAll(items); }
        }

        if ("tapAt".equals(op)) {
          int tx = (int) jsonLong(body, "x", -1), ty = (int) jsonLong(body, "y", -1);
          List<Item> items = fetchItems(displayId, null);
          try {
            Item bestClick = null, bestEd = null;
            for (Item it : items) {
              if (!it.enabled) continue;
              if (tx < it.rect.left || tx > it.rect.right || ty < it.rect.top || ty > it.rect.bottom) continue;
              if (it.editable && (bestEd == null || it.area() < bestEd.area())) bestEd = it;
              if (it.clickable && (bestClick == null || it.area() < bestClick.area())) bestClick = it;
            }
            if (bestEd != null && (bestClick == null || bestEd.area() <= bestClick.area())) {
              return "{\"ok\":false,\"blocked\":true,\"error\":\"目标位于可编辑输入框，请用 setText 输入\",\"displayXY\":[" + tx + "," + ty + "]}";
            }
            if (bestClick != null) {
              boolean acted = bestClick.node.performAction(AccessibilityNodeInfo.ACTION_CLICK);
              return "{\"ok\":true,\"method\":\"a11y-tapAt\",\"actionResult\":" + acted + ",\"displayXY\":[" + bestClick.rect.centerX() + "," + bestClick.rect.centerY() + "]}";
            }
            return "{\"ok\":false,\"needRawTap\":true,\"displayXY\":[" + tx + "," + ty + "]}";
          } finally { recycleAll(items); }
        }

        if ("waitText".equals(op)) {
          int timeout = (int) jsonLong(body, "timeoutMs", 5000);
          if (timeout < 100) timeout = 100;
          if (timeout > 25000) timeout = 25000;
          boolean gone = jsonBool(body, "gone");
          long deadline = System.currentTimeMillis() + timeout;
          long start = System.currentTimeMillis();
          int polls = 0;
          while (true) {
            boolean[] wtrunc = {false};
            List<Item> items = fetchItems(displayId, wtrunc);
            boolean found = false;
            try {
              for (Item it : items) { if (matches(it, text, exact)) { found = true; break; } }
            } finally { recycleAll(items); }
            polls++;
            boolean ok = gone ? !found : found;
            if (ok || System.currentTimeMillis() >= deadline) {
              return "{\"ok\":true,\"hit\":" + ok + ",\"gone\":" + gone + ",\"waitedMs\":" + (System.currentTimeMillis() - start) + ",\"polls\":" + polls + ",\"truncated\":" + wtrunc[0] + "}";
            }
            try { Thread.sleep(130); } catch (Throwable ignore) {}
          }
        }

        boolean[] trunc = {false};
        List<Item> all = fetchItems(displayId, trunc);
        boolean opTruncated = trunc[0];
        try {
          boolean isText = "setText".equals(op);
          Item target = pickTarget(all, text, exact, index, isText);
          if (target == null) {
            return "{\"ok\":false,\"error\":\"未找到文字「" + esc(text) + "」对应的控件\",\"visibleLabels\":"
                + visibleLabelsJson(all, 15) + ",\"truncated\":" + opTruncated + "}";
          }
          String label = labelOfOriginal(all, text, exact, index, target);
          int cx = target.rect.centerX(), cy = target.rect.centerY();

          if ("click".equals(op)) {
            boolean acted = false;
            try { acted = target.node.performAction(AccessibilityNodeInfo.ACTION_CLICK); } catch (Throwable ignore) {}
            return "{\"ok\":true,\"actionResult\":" + acted + ",\"tappedText\":\"" + esc(label) + "\",\"displayXY\":[" + cx + "," + cy + "],\"bounds\":["
                + target.rect.left + "," + target.rect.top + "," + target.rect.right + "," + target.rect.bottom + "]}";
          }

          if ("setText".equals(op)) {
            if (!target.editable && text.trim().length() > 0) {
              // Fake search bar pattern: click the matched label to open/focus the real input field, then re-locate.
              final int origCx = cx, origCy = cy;
              try { target.node.performAction(AccessibilityNodeInfo.ACTION_CLICK); } catch (Throwable ignore) {}
              recycleAll(all);
              boolean[] trunc2 = {false};
              all = fetchItems(displayId, trunc2);
              if (trunc2[0]) opTruncated = true;
              Thread.sleep(600);
              Item retryTarget = pickTarget(all, text, exact, index, true);
              if (retryTarget != null && retryTarget.editable) {
                target = retryTarget;
                cx = target.rect.centerX(); cy = target.rect.centerY();
                label = label.length() > 0 ? label : target.label();
              } else {
                target = pickTarget(all, "", exact, 0, true);
                if (target != null) { cx = target.rect.centerX(); cy = target.rect.centerY(); label = target.label(); }
                else {
                  return "{\"ok\":false,\"needTapXY\":[" + origCx + "," + origCy + "],\"error\":\"需要先点击目标位置打开输入框\",\"displayXY\":[" + origCx + "," + origCy + "],\"truncated\":" + opTruncated + "}";
                }
              }
            }
            if (target == null || !target.editable) {
              return "{\"ok\":false,\"error\":\"未找到可编辑输入框\",\"displayXY\":[" + cx + "," + cy + "],\"truncated\":" + opTruncated + "}";
            }
            Bundle args = new Bundle();
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value);
            // Phase 1: pure ACTION_SET_TEXT without ACTION_FOCUS. Focusing an input on an
            // untrusted virtual display routes its soft keyboard to the physical main display.
            boolean acted = false;
            try { acted = target.node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args); } catch (Throwable ignore) {}
            final String[] afterHolder = new String[]{""};
            boolean verified = verifyText(target.node, value, afterHolder);
            // Phase 2: only if pure SET_TEXT failed verification, fall back to ACTION_FOCUS first.
            if (!verified) {
              try { target.node.performAction(AccessibilityNodeInfo.ACTION_FOCUS); } catch (Throwable ignore) {}
              Thread.sleep(150);
              try { acted = target.node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args); } catch (Throwable ignore) {}
              verified = verifyText(target.node, value, afterHolder);
            }
            String after = afterHolder[0] == null ? "" : afterHolder[0];
            return "{\"ok\":true,\"method\":\"" + (verified ? "direct-setText" : "focus-retry") + "\",\"actionResult\":" + acted + ",\"verified\":" + (verified || (acted && after.length() > 0)) + ",\"afterText\":\""
                + esc(after.length() > 120 ? after.substring(0, 120) : after) + "\",\"label\":\"" + esc(label)
                + "\",\"displayXY\":[" + cx + "," + cy + "]}";
          }

          return "{\"ok\":false,\"error\":\"未知 op: " + esc(op) + "\"}";
        } finally { recycleAll(all); }
      }
    } catch (Throwable t) {
      return "{\"ok\":false,\"error\":\"" + esc(String.valueOf(t)) + "\"}";
    }
  }

  // Minimal JSON field readers (flat bodies only; handles standard JSON escapes).
  static int jsonSkip(String s, int i) {
    while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++;
    return i;
  }

  static String jsonStr(String s, String key) {
    String pat = "\"" + key + "\"";
    int idx = s.indexOf(pat);
    if (idx < 0) return null;
    int i = jsonSkip(s, idx + pat.length());
    if (i >= s.length() || s.charAt(i) != ':') return null;
    i = jsonSkip(s, i + 1);
    if (i >= s.length() || s.charAt(i) != '"') return null;
    i++;
    StringBuilder sb = new StringBuilder();
    while (i < s.length()) {
      char c = s.charAt(i++);
      if (c == '"') return sb.toString();
      if (c == '\\' && i < s.length()) {
        char e = s.charAt(i++);
        if (e == 'n') sb.append('\n');
        else if (e == 'r') sb.append('\r');
        else if (e == 't') sb.append('\t');
        else if (e == 'b') sb.append('\b');
        else if (e == 'f') sb.append('\f');
        else if (e == 'u' && i + 4 <= s.length()) {
          try { sb.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; } catch (Throwable t) {}
        } else sb.append(e);
      } else sb.append(c);
    }
    return null;
  }

  static long jsonLong(String s, String key, long def) {
    String pat = "\"" + key + "\"";
    int idx = s.indexOf(pat);
    if (idx < 0) return def;
    int i = jsonSkip(s, idx + pat.length());
    if (i >= s.length() || s.charAt(i) != ':') return def;
    i = jsonSkip(s, i + 1);
    StringBuilder sb = new StringBuilder();
    while (i < s.length() && (Character.isDigit(s.charAt(i)) || s.charAt(i) == '-')) sb.append(s.charAt(i++));
    try { return Long.parseLong(sb.toString()); } catch (Throwable t) { return def; }
  }

  static boolean jsonBool(String s, String key) {
    String pat = "\"" + key + "\"";
    int idx = s.indexOf(pat);
    if (idx < 0) return false;
    int i = jsonSkip(s, idx + pat.length());
    if (i >= s.length() || s.charAt(i) != ':') return false;
    i = jsonSkip(s, i + 1);
    return s.startsWith("true", i);
  }

  public static void main(String[] args) throws Exception {
    int displayId = 0, port = 0;
    for (int i = 0; i < args.length; i++) {
      if ("-d".equals(args[i]) && i + 1 < args.length) displayId = Integer.parseInt(args[++i]);
      else if ("-s".equals(args[i]) && i + 2 < args.length) { port = Integer.parseInt(args[++i]); token = args[++i]; }
    }
    Looper.prepareMainLooper();
    try {
      Class<?> at = Class.forName("android.app.ActivityThread");
      Object thr = at.getMethod("systemMain").invoke(null);
      Context sys = (Context) at.getMethod("getSystemContext").invoke(thr);
      ctx = sys.createPackageContext("com.android.shell", 0);
    } catch (Throwable ignore) {}
    if (port > 0) {
      // Retry initial connection a few times in case another UiAutomation is detaching.
      Exception lastErr = null;
      for (int i = 0; i < 4; i++) {
        try { connectOnce(); lastErr = null; break; }
        catch (Throwable t) { lastErr = new Exception(String.valueOf(t)); Thread.sleep(600); }
      }
      if (lastErr != null) throw lastErr;
      ServerSocket ss = new ServerSocket(port, 16, InetAddress.getByName("127.0.0.1"));
      System.out.println("UIDUMP_READY port=" + port + " v" + VERSION);
      System.out.flush();
      // Bounded worker pool: slow /op (e.g. scrollTo up to 10 rounds x 400ms) must not
      // block /health or /nodes. UiAutomation access is still serialized by lock, while
      // /health stays outside lock and answers immediately.
      final ThreadPoolExecutor pool = new ThreadPoolExecutor(
          4, 12, 30L, TimeUnit.SECONDS,
          new ArrayBlockingQueue<Runnable>(64),
          new ThreadFactory() {
            private int n = 0;
            public Thread newThread(Runnable r) {
              Thread t = new Thread(r, "uidump-conn-" + (++n));
              t.setDaemon(true);
              return t;
            }
          },
          new ThreadPoolExecutor.AbortPolicy());
      while (true) {
        final Socket sock = ss.accept();
        try { sock.setSoTimeout(SOCKET_TIMEOUT_MS); } catch (Throwable ignore) {}
        final Runnable task = new Runnable() {
          public void run() {
            try { handleSocket(sock); }
            catch (Throwable ignore) { try { sock.close(); } catch (Throwable ignore2) {} }
          }
        };
        try {
          pool.execute(task);
        } catch (RejectedExecutionException ree) {
          // Queue full / pool saturated: run inline on the accept thread rather than
          // dropping the connection or growing memory. This still completes the request
          // (serialized by lock) without OOM.
          try { task.run(); } catch (Throwable ignore) {}
        } catch (Throwable t) {
          try { sock.close(); } catch (Throwable ignore2) {}
        }
      }
    } else {
      int code = 0;
      String res = "[]";
      try { connectOnce(); synchronized (lock) { res = dumpDisplay(displayId).json; } }
      catch (Throwable t) { System.err.println("dump err: " + t); code = 1; }
      try {
        StringBuilder sb = new StringBuilder(res);
        byte[] bytes = sb.toString().getBytes("UTF-8");
        OutputStream os = new java.io.FileOutputStream(java.io.FileDescriptor.out);
        os.write(bytes); os.flush();
      } catch (Throwable ignore) {}
      disconnectQuietly();
      System.exit(code);
    }
  }

  // Handle one connection. Runs on a pool worker thread; UiAutomation access is
  // serialized by lock, /health bypasses lock entirely.
  static void handleSocket(final Socket sock) {
    try {
      InputStream in = sock.getInputStream();
      ByteArrayOutputStream hdrBuf = new ByteArrayOutputStream();
      int state = 0, c;
      while ((c = in.read()) >= 0 && hdrBuf.size() < 16384) {
        hdrBuf.write(c);
        if (c == '\r') { if (state == 0 || state == 2) state++; else state = 1; }
        else if (c == '\n') { if (state == 1 || state == 3) state++; else state = 0; }
        else state = 0;
        if (state == 4) break;
      }
      String headers = hdrBuf.toString("UTF-8");
      String first = headers.split("\r\n")[0];
      String[] parts = first.split(" ");
      String method = parts.length > 0 ? parts[0] : "GET";
      String path = parts.length > 1 ? parts[1] : "/";
      String tok = null;
      int contentLen = 0;
      for (String line : headers.split("\r\n")) {
        String low = line.toLowerCase(Locale.US);
        if (low.startsWith("x-token:")) tok = line.substring(8).trim();
        else if (low.startsWith("content-length:")) {
          try { contentLen = Integer.parseInt(line.substring(15).trim()); } catch (Throwable ignore) {}
        }
      }
      String bodyStr = "";
      if (contentLen > 0 && contentLen <= 1024 * 1024) {
        byte[] b = new byte[contentLen];
        int off = 0;
        while (off < contentLen) {
          int r = in.read(b, off, contentLen - off);
          if (r < 0) break;
          off += r;
        }
        bodyStr = new String(b, 0, off, "UTF-8");
      }

      byte[] out;
      if (!token.equals(tok)) {
        out = "{\"ok\":false,\"error\":\"unauthorized\"}".getBytes("UTF-8");
      } else if (path.startsWith("/health")) {
        // Must never call ensureConnected() or acquire lock: answers instantly even while
        // a slow /op holds the lock.
        out = ("{\"ok\":true,\"service\":\"UiDump\",\"version\":" + VERSION + ",\"epoch\":" + EPOCH + "}").getBytes("UTF-8");
      } else if ("/op".equals(path) && "POST".equals(method)) {
        out = handleOp(bodyStr).getBytes("UTF-8");
      } else if (path.startsWith("/nodes/")) {
        try {
          final int did = parseDisplayIdFromPath(path, 7);
          final long known = parseKnownQuery(path);
          out = handleNodes(did, known).getBytes("UTF-8");
        } catch (Throwable t) {
          out = ("{\"ok\":false,\"error\":\"" + esc(String.valueOf(t)) + "\"}").getBytes("UTF-8");
        }
      } else {
        try {
          final int did = parseDisplayIdFromPath(path, 0);
          String res;
          synchronized (lock) { res = dumpDisplay(did).json; }
          out = res.getBytes("UTF-8");
        } catch (Throwable t) {
          out = "[]".getBytes("UTF-8");
        }
      }
      OutputStream os = sock.getOutputStream();
      os.write(("HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: " + out.length + "\r\nConnection: close\r\n\r\n").getBytes("UTF-8"));
      os.write(out);
      os.flush();
    } catch (Throwable ignore) {
    } finally {
      try { sock.close(); } catch (Throwable ignore) {}
    }
  }

  /**
   * Parse a displayId from a request path. fromIndex is the offset after the prefix
   * ("/nodes/" -> 7). The regex strips any query string / trailing junk so "/nodes/12?known=42"
   * and "/12?known=42" both yield 12.
   */
  static int parseDisplayIdFromPath(String path, int fromIndex) {
    String rest = path.length() > fromIndex ? path.substring(fromIndex) : "";
    // Extract the leading integer (allows optional leading '-' and stops at '?' or '/')
    int i = 0;
    while (i < rest.length() && rest.charAt(i) != '-' && !Character.isDigit(rest.charAt(i))) i++;
    int start = i;
    if (i < rest.length() && rest.charAt(i) == '-') i++;
    while (i < rest.length() && Character.isDigit(rest.charAt(i))) i++;
    if (i == start) throw new NumberFormatException("no displayId in path: " + path);
    return Integer.parseInt(rest.substring(start, i));
  }

  /** Parse optional ?known=<version> (long). Returns -1 when absent or unparsable. */
  static long parseKnownQuery(String path) {
    int q = path.indexOf('?');
    if (q < 0 || q + 1 >= path.length()) return -1L;
    String query = path.substring(q + 1);
    String[] kv = query.split("&");
    for (String pair : kv) {
      int eq = pair.indexOf('=');
      if (eq <= 0) continue;
      String k = pair.substring(0, eq).trim();
      if (!"known".equals(k)) continue;
      String v = pair.substring(eq + 1).trim();
      try { return Long.parseLong(v); } catch (Throwable ignore) { return -1L; }
    }
    return -1L;
  }

  /**
   * Build /nodes/<did> response with snapshot version + notModified support.
   * Caller holds no lock; we take lock for the entire dump + cache update so the
   * version/lastNodes state stays consistent across concurrent requests.
   */
  static String handleNodes(int did, long known) throws Exception {
    synchronized (lock) {
      DumpResult res = dumpDisplay(did);
      Snapshot prev = snapshots.get(did);
      Snapshot cur;
      if (prev != null && res.json.equals(prev.json)) {
        prev.touchedAt = System.currentTimeMillis();
        prev.truncated = res.truncated;
        prev.pkg = res.pkg;
        cur = prev;
      } else {
        nodeVersion++;
        cur = new Snapshot(res.json, nodeVersion, res.truncated, res.pkg);
        snapshots.remove(did);
        snapshots.put(did, cur);
        while (snapshots.size() > MAX_SNAPSHOTS) {
          Integer oldest = snapshots.keySet().iterator().next();
          snapshots.remove(oldest);
        }
      }
      if (known >= 0 && known == cur.version) {
        return "{\"ok\":true,\"displayId\":" + did + ",\"version\":" + cur.version
            + ",\"notModified\":true,\"truncated\":" + cur.truncated + ",\"pkg\":\"" + esc(cur.pkg)
            + "\",\"nodes\":[]}";
      }
      return "{\"ok\":true,\"displayId\":" + did + ",\"version\":" + cur.version
          + ",\"truncated\":" + cur.truncated
          + ",\"pkg\":\"" + esc(cur.pkg)
          + "\",\"nodes\":" + res.json + "}";
    }
  }

  static String intListJson(List<Integer> ids) {
    StringBuilder sb = new StringBuilder("[");
    if (ids != null) {
      for (int i = 0; i < ids.size(); i++) {
        if (i > 0) sb.append(',');
        sb.append(ids.get(i));
      }
    }
    return sb.append(']').toString();
  }
}
