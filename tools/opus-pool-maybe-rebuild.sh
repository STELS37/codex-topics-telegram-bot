#!/usr/bin/env bash
# Throttled trigger for the bot-side Opus IP-map rebuild. Invoked by
# opus-pool-rebuild-trigger.path whenever the shared live pool (/run/live-proxy/live.tsv)
# changes. Runs the heavy rebuild ONLY if: (a) the map is older than MIN_INTERVAL, and
# (b) the live pool actually has NEW IPs not yet in our map. Otherwise it exits cheaply.
set -uo pipefail
MAP=/etc/codex-topics-telegram-bot.opus-pool.json
API="${LIVE_PROXY_API:-http://127.0.0.1:18099}"
MIN_INTERVAL="${OPUS_REBUILD_MIN_INTERVAL_S:-1500}"   # >=25 min between heavy rebuilds
MIN_NEW="${OPUS_REBUILD_MIN_NEW:-3}"                   # need >=3 new IPs to bother
now=$(date +%s)

# already running?
systemctl is-active --quiet opus-pool-rebuild.service && { echo "skip: rebuild already running"; exit 0; }

# throttle by map age
if [ -f "$MAP" ]; then
  age=$(( now - $(stat -c %Y "$MAP" 2>/dev/null || echo 0) ))
  [ "$age" -lt "$MIN_INTERVAL" ] && { echo "skip: map age ${age}s < ${MIN_INTERVAL}s"; exit 0; }
fi

# count NEW live IPs not already in the map
new=$(API="$API" MAP="$MAP" node -e '
const http=require("http"), fs=require("fs");
const api=process.env.API, map=process.env.MAP;
const get=u=>new Promise((res,rej)=>{const r=http.get(u,x=>{let s="";x.on("data",d=>s+=d);x.on("end",()=>res(s))});r.on("error",rej);r.setTimeout(5000,()=>{r.destroy();rej(new Error("t"))});});
(async()=>{
  let live=[]; try{live=JSON.parse(await get(api+"/live.json"))}catch(_){}
  const liveIps=new Set(live.map(x=>x&&x.ip).filter(Boolean));
  let routes=[]; try{routes=(JSON.parse(fs.readFileSync(map,"utf8")).routes||[])}catch(_){}
  const mapIps=new Set(routes.map(r=>r&&r.ip).filter(Boolean));
  let n=0; for(const ip of liveIps) if(!mapIps.has(ip)) n++;
  console.log(n);
})().catch(()=>console.log(0));
' 2>/dev/null)
new=${new:-0}

if [ "$new" -ge "$MIN_NEW" ]; then
  echo "trigger: ${new} new IPs in pool -> starting rebuild"
  systemctl start --no-block opus-pool-rebuild.service
else
  echo "skip: only ${new} new IPs (< ${MIN_NEW})"
fi
