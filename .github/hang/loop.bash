#!/usr/bin/env bash
# Temporary: repeat the transport test command and report runs that never exit.
cd transport
if [ "$1" = tracked ]; then
  sed -i.bak 's/const origin = http2.createSecureServer({ key, cert });/const origin = trackHttp2Connections(http2.createSecureServer({ key, cert }));/' test/index.test.ts
  rm test/index.test.ts.bak; git diff --stat
fi
export HANG_LOG="$PWD/hang.log"
for _ in 1 2 3; do (while :; do :; done) & done
burners=$(jobs -p)
runs=0; hangs=0; end=$((SECONDS + 600))
while [ $SECONDS -lt $end ] && [ $hangs -lt 5 ]; do
  : > "$HANG_LOG"; runs=$((runs + 1))
  NODE_OPTIONS="--import=$PWD/../.github/hang/diag.mjs" node --experimental-test-coverage --test --test-reporter="$PWD/../.github/hang/reporter.mjs" --test-reporter-destination=stdout -- test/*.test.ts > out.log 2>&1 &
  pid=$!
  for _ in $(seq 80); do kill -0 $pid 2>/dev/null || break; sleep 0.5; done
  if kill -0 $pid 2>/dev/null; then
    hangs=$((hangs + 1)); echo "=== HANG in run $runs"; cat "$HANG_LOG"
    netstat -an -p tcp | grep 127.0.0.1 | grep -v TIME_WAIT | head -40
    pkill -P $pid; kill $pid
  elif ! wait $pid; then echo "=== FAIL in run $runs"; grep fail "$HANG_LOG"; tail -5 out.log; fi
done
kill $burners
echo "RESULT runs=$runs hangs=$hangs"
