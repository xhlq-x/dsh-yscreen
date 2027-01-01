#!/system/bin/sh
# Bundled vs12 daemon launcher. Expects env: DEX_PATH, PORT (default 18260), TOKEN_FILE.
PORT="${PORT:-18260}"
DIR="$(dirname "$0")"
TOKEN_FILE="${TOKEN_FILE:-/data/local/tmp/vs12/token}"
DEX="${DEX_PATH:-/data/local/tmp/vs12/vs12-daemon.dex}"
BCP_FILE="/data/local/tmp/vs12/bootcp.txt"
mkdir -p /data/local/tmp/vs12

if [ -n "$DEX_SHA256" ]; then
  if command -v sha256sum >/dev/null 2>&1; then
    ACT_SHA=$(sha256sum "$DEX" 2>/dev/null | awk '{print $1}')
  else
    ACT_SHA=$(toybox sha256sum "$DEX" 2>/dev/null | awk '{print $1}')
  fi
  ACT_SHA=$(echo "$ACT_SHA" | tr 'A-F' 'a-f')
  EXP_SHA=$(echo "$DEX_SHA256" | tr 'A-F' 'a-f')
  if [ -z "$ACT_SHA" ] || [ "$ACT_SHA" != "$EXP_SHA" ]; then
    echo "DEX_SHA256_MISMATCH expected=$EXP_SHA actual=$ACT_SHA"
    exit 1
  fi
fi

if [ ! -s "$BCP_FILE" ]; then
  for sp in $(pidof shizuku_server) $(pidof system_server); do
    if [ -r "/proc/$sp/environ" ]; then
      BCP=$(tr '\0' '\n' < "/proc/$sp/environ" 2>/dev/null | grep '^BOOTCLASSPATH=' | cut -d= -f2-)
      if [ -n "$BCP" ]; then echo "$BCP" > "$BCP_FILE"; break; fi
    fi
  done
fi
if [ ! -s "$BCP_FILE" ]; then
  echo "/apex/com.android.art/javalib/core-oj.jar:/apex/com.android.art/javalib/core-libart.jar:/apex/com.android.art/javalib/okhttp.jar:/apex/com.android.art/javalib/bouncycastle.jar:/apex/com.android.art/javalib/apache-xml.jar:/system/framework/framework.jar:/system/framework/framework-graphics.jar:/system/framework/ext.jar:/system/framework/telephony-common.jar:/system/framework/voip-common.jar:/system/framework/ims-common.jar:/apex/com.android.i18n/javalib/core-icu4j.jar:/apex/com.android.conscrypt/javalib/conscrypt.jar:/apex/com.android.appsearch/javalib/framework-appsearch.jar" > "$BCP_FILE"
fi
BCP=$(cat "$BCP_FILE")
if [ ! -s "$TOKEN_FILE" ]; then cat /proc/sys/kernel/random/uuid > "$TOKEN_FILE"; fi
chmod 600 "$TOKEN_FILE"
TOK=$(cat "$TOKEN_FILE")
chmod 600 "$DEX" 2>/dev/null

for p in $(pidof app_process); do
  if tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q Vs12Daemon; then kill -9 "$p" 2>/dev/null; fi
done
sleep 1

cat > /data/local/tmp/vs12/run-daemon.sh <<INNER
#!/system/bin/sh
export BOOTCLASSPATH="$BCP"
export CLASSPATH="$DEX"
exec /system/bin/app_process /system/bin dsh.Vs12Daemon $PORT "$TOK"
INNER
chmod 700 /data/local/tmp/vs12/run-daemon.sh
rm -f /data/local/tmp/vs12/vsd.log
setsid /data/local/tmp/vs12/run-daemon.sh </dev/null >>/data/local/tmp/vs12/vsd.log 2>&1 &
i=0
while [ $i -lt 20 ]; do
  if grep -q 'READY 127.0.0.1' /data/local/tmp/vs12/vsd.log 2>/dev/null; then break; fi
  sleep 0.3
  i=$((i + 1))
done
cat /data/local/tmp/vs12/vsd.log
