#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ENV_FILE = process.env.BOT_ENV_FILE || '/etc/codex-topics-telegram-bot.env';
const OPUS_POOL_FILE = process.env.OPUS_PROXY_POOL_FILE || '/etc/codex-topics-telegram-bot.opus-pool.json';
const DATA_DIR = process.env.DATA_DIR || '/opt/codex-topics-telegram-bot/data';
const SAMPLE_PRIORITY = Math.max(0, Number(process.env.SAMPLE_PRIORITY || 2));
const SAMPLE_ORDINARY = Math.max(0, Number(process.env.SAMPLE_ORDINARY || 2));
const SAMPLE_ORDINARY_OFFSET = Math.max(0, Number(process.env.SAMPLE_ORDINARY_OFFSET || 0));
const AUDIT_ENDPOINTS = new Set(String(process.env.AUDIT_ENDPOINTS || '').split(',').map((x) => x.trim()).filter(Boolean));
const AUDIT_KEY_IDS = new Set(String(process.env.AUDIT_KEY_IDS || '').split(',').map((x) => x.trim()).filter(Boolean));
const CLAUDE_TIMEOUT_MS = Math.max(8000, Number(process.env.CLAUDE_TIMEOUT_MS || 25000));
const HTTP_TIMEOUT_MS = Math.max(5000, Number(process.env.HTTP_TIMEOUT_MS || 15000));
const CLAUDE_CONCURRENCY = Math.max(1, Number(process.env.CLAUDE_CONCURRENCY || 1));
const HTTP_CONCURRENCY = Math.max(1, Number(process.env.HTTP_CONCURRENCY || 2));
const OFFICIAL_CLAUDE_BIN = process.env.CLAUDE_BIN || '/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe';
const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
const OUT_FILE = process.env.AUDIT_OUT || path.join(DATA_DIR, `freemodel-endpoint-matrix-${stamp}.json`);

function loadEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return out;
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function split(value) {
  return String(value || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
}
function keyId(key) {
  return crypto.createHash('sha256').update(String(key || '')).digest('hex').slice(-12);
}
function safeOneLine(value, max = 180) {
  return String(value || '').replace(/fe_oa_[A-Za-z0-9_.-]+/g, 'fe_oa_…')
    .replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function classify(status, text, transportError = '', endpointTier = 0) {
  const raw = `${transportError || ''} ${text || ''}`.toLowerCase();
  if (/curl:\s*\(28\)|timed?\s*out|timeout|signal.*term|signal.*kill/.test(raw)) return 'timeout';
  if (transportError && /econn|connect|socket|tls|dns|proxy|resolve/.test(raw)) return 'network_error';
  if (status >= 200 && status < 300) return 'ok';
  if (/only workbuddy client|unsupported[_ -]?client|workbuddy client/.test(raw)) return 'client_gate';
  if (/tier\s*2|t2\+|upgrade.*tier\s*2|requires?.*tier\s*2/.test(raw)) return 'tier2_required';
  if (/tier\s*1|t1\+|upgrade.*tier\s*1|requires?.*tier\s*1|subscription.*required|paid.*required|plan.*required/.test(raw)) return 'tier1_required';
  if (status === 403 && /account tier|tier is insufficient|tier insufficient/.test(raw)) return endpointTier >= 2 ? 'tier2_required' : 'tier1_required';
  if (/model.*not.*available|model.*not.*found|unsupported model/.test(raw) || status === 404) return 'model_unavailable';
  if (status === 401 || /invalid api key|invalid token|unauthorized|authentication failed/.test(raw)) return 'invalid';
  if (status === 402 || status === 429 || /rate[_ -]?limit|usage limit|quota|insufficient.*balance/.test(raw)) return 'rate_limit';
  if (status === 403 && /disabled|organization disabled|account disabled/.test(raw)) return 'dead';
  if (status === 403 || /forbidden|access denied|not allowed|permission/.test(raw)) return 'endpoint_access';
  if (status === 405) return 'route_incompatible';
  if (status >= 500 || /server[_ -]?error|overloaded|service unavailable|bad gateway/.test(raw)) return 'server_error';
  if (transportError) return 'network_error';
  return `http_${status || 0}`;
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length); let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) { const i = cursor++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
function selectKeys(env) {
  const priority = [...new Set(split(env.FREEMODEL_CLAUDE_PRIORITY_API_KEYS))];
  const all = [...new Set([
    env.FREEMODEL_CLAUDE_CODE_API_KEY,
    ...split(env.FREEMODEL_CLAUDE_FALLBACK_API_KEYS),
    ...priority
  ].filter(Boolean))];
  const prioritySet = new Set(priority);
  const success = readJson(path.join(DATA_DIR, 'claude-key-success.json'), {});
  const pool = readJson(OPUS_POOL_FILE, { routes: [] });
  const poolRows = Array.isArray(pool.routes) ? pool.routes : [];
  const proxyByKey = new Map(poolRows.filter((x) => x && x.key).map((x) => [x.key, x.endpoint && x.endpoint !== 'DIRECT' ? x.endpoint : '']));
  const ordinary = all.filter((key) => !prioritySet.has(key));
  ordinary.sort((a, b) => {
    const av = success[String(a).slice(-12)] || {};
    const bv = success[String(b).slice(-12)] || {};
    const at = Number(av.lastOkAt || av.at || 0);
    const bt = Number(bv.lastOkAt || bv.at || 0);
    const ap = proxyByKey.has(a) ? 1 : 0;
    const bp = proxyByKey.has(b) ? 1 : 0;
    if (bp !== ap) return bp - ap;
    return bt - at;
  });
  const allRows = [
    ...priority.map((key) => ({ key, keyClass: 'priority', proxy: '' })),
    ...ordinary.map((key) => ({ key, keyClass: 'ordinary', proxy: proxyByKey.get(key) || '' }))
  ].map((row) => ({ ...row, id: keyId(row.key) }));
  if (AUDIT_KEY_IDS.size) return allRows.filter((row) => AUDIT_KEY_IDS.has(row.id));
  return [
    ...allRows.filter((row) => row.keyClass === 'priority').slice(0, SAMPLE_PRIORITY),
    ...allRows.filter((row) => row.keyClass === 'ordinary').slice(SAMPLE_ORDINARY_OFFSET, SAMPLE_ORDINARY_OFFSET + SAMPLE_ORDINARY)
  ];
}
function claudeProbe(row, endpoint, model) {
  return new Promise((resolve) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-endpoint-claude-'));
    const settings = path.join(work, 'settings.json');
    fs.writeFileSync(settings, JSON.stringify({
      env: { ANTHROPIC_BASE_URL: endpoint.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      permissions: { allow: [], deny: [] },
      apiKeyHelper: 'printf %s "$FREEMODEL_CLAUDE_CODE_API_KEY"'
    }), { mode: 0o600 });
    const env = { ...process.env,
      HOME: work,
      FREEMODEL_CLAUDE_CODE_API_KEY: row.key,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost'
    };
    for (const name of ['ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL','ANTHROPIC_CUSTOM_HEADERS','CLAUDE_CODE_OAUTH_TOKEN','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX']) delete env[name];
    for (const name of ['HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','https_proxy','http_proxy','all_proxy']) delete env[name];
    if (endpoint.tier === 0 && row.proxy) {
      env.HTTPS_PROXY = row.proxy; env.HTTP_PROXY = row.proxy; env.ALL_PROXY = row.proxy;
    }
    const args = ['--bare','--settings',settings,'-p','Reply exactly OK','--model',model,'--output-format','stream-json','--verbose'];
    const started = Date.now(); let firstUseful = 0; let stdout = ''; let stderr = ''; let done = false;
    const child = spawn(OFFICIAL_CLAUDE_BIN, args, { env, stdio: ['ignore','pipe','pipe'] });
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch (_) {} setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 1500).unref(); }, CLAUDE_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      const text = String(chunk || ''); stdout = (stdout + text).slice(-20000);
      if (!firstUseful && /"type"\s*:\s*"assistant"|"subtype"\s*:\s*"success"/.test(text)) firstUseful = Date.now();
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk || '')).slice(-12000); });
    const finish = (error, code, signal) => {
      if (done) return; done = true; clearTimeout(timer);
      try { fs.rmSync(work, { recursive: true, force: true }); } catch (_) {}
      const totalMs = Date.now() - started;
      const statusMatch = /(?:API Error:|status(?: code)?[:=]?)\s*(\d{3})/i.exec(`${stdout}\n${stderr}`);
      const status = Number(statusMatch && statusMatch[1] || 0);
      const hasApiError = Boolean(status || /"type"\s*:\s*"system"[^\n]*"subtype"\s*:\s*"api_retry"/.test(stdout));
      const ok = /"subtype"\s*:\s*"success"/.test(stdout) && !hasApiError;
      const raw = safeOneLine(stderr || stdout || (error && error.message) || `exit ${code} ${signal || ''}`);
      resolve({ family: 'anthropic', endpoint: endpoint.name, tier: endpoint.tier, url: endpoint.url, keyId: row.id, keyClass: row.keyClass,
        via: endpoint.tier === 0 && row.proxy ? 'pinned_proxy' : 'direct', ok, kind: ok ? 'ok' : classify(status, raw, error ? error.message : '', endpoint.tier),
        status, firstUsefulMs: firstUseful ? firstUseful - started : null, totalMs, reason: ok ? '' : raw });
    };
    child.on('error', (error) => finish(error, 0, 'error'));
    child.on('close', (code, signal) => finish(null, code, signal));
  });
}
function openAiProbe(row, endpoint, model, pathName = '/v1/responses') {
  return new Promise((resolve) => {
    const headerFile = path.join(os.tmpdir(), `fm-endpoint-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.headers`);
    fs.writeFileSync(headerFile, `content-type: application/json\nauthorization: Bearer ${row.key}\n`, { mode: 0o600 });
    const body = pathName.endsWith('/responses')
      ? JSON.stringify({ model, input: 'Reply exactly OK', max_output_tokens: 16, stream: false })
      : JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply exactly OK' }], max_tokens: 16, stream: false });
    const url = `${endpoint.url}${pathName}`;
    const args = ['--silent','--show-error','--max-time',String(Math.ceil(HTTP_TIMEOUT_MS/1000)),'--noproxy','', '--header',`@${headerFile}`,'--data-binary',body,
      '--write-out','\n__METRICS__:%{http_code}:%{time_starttransfer}:%{time_total}',url];
    if (endpoint.tier === 0 && endpoint.name === 'api' && row.proxy) args.splice(6, 0, '--proxy', row.proxy);
    const started = Date.now(); let stdout=''; let stderr='';
    const env={...process.env}; for (const n of ['HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','https_proxy','http_proxy','all_proxy']) delete env[n];
    const child=spawn('/usr/bin/curl',args,{env,stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',(c)=>{stdout=(stdout+String(c||'')).slice(-30000);});
    child.stderr.on('data',(c)=>{stderr=(stderr+String(c||'')).slice(-12000);});
    const finish=(error,code,signal)=>{
      try{fs.unlinkSync(headerFile);}catch(_){}
      const marker='\n__METRICS__:'; const at=stdout.lastIndexOf(marker); const metrics=at>=0?stdout.slice(at+marker.length).trim().split(':'):[];
      const response=at>=0?stdout.slice(0,at):stdout; const status=Number(metrics[0]||0); const ttfbMs=Math.round(Number(metrics[1]||0)*1000); const totalMs=Math.round(Number(metrics[2]||0)*1000)||(Date.now()-started);
      const raw=safeOneLine(response||stderr||(error&&error.message)||`exit ${code} ${signal||''}`);
      const kind=classify(status,raw,error?error.message:'',endpoint.tier);
      resolve({family:'openai',endpoint:endpoint.name,tier:endpoint.tier,url:endpoint.url,path:pathName,keyId:row.id,keyClass:row.keyClass,
        via:endpoint.tier===0&&endpoint.name==='api'&&row.proxy?'pinned_proxy':'direct',ok:status>=200&&status<300,kind,status,firstUsefulMs:ttfbMs,totalMs,reason:status>=200&&status<300?'':raw});
    };
    child.on('error',(e)=>finish(e,0,'error')); child.on('close',(c,s)=>finish(null,c,s));
  });
}
async function main(){
  const env=loadEnv(ENV_FILE); const selected=selectKeys(env);
  if(!selected.length) throw new Error('no keys selected');
  const claudeEndpoints=[
    {name:'cc',tier:0,url:'https://cc.freemodel.dev'},
    {name:'api-cc',tier:1,url:'https://api-cc.freemodel.dev'},
    {name:'cc-t2',tier:2,url:'https://cc-t2.freemodel.dev'}
  ];
  const openAiEndpoints=[
    {name:'api',tier:0,url:'https://api.freemodel.dev'},
    {name:'vip-sg',tier:1,url:'https://vip-sg.freemodel.dev'},
    {name:'api-t2-sg',tier:2,url:'https://api-t2-sg.freemodel.dev'},
    {name:'work',tier:0,url:'https://work.freemodel.dev'}
  ];
  const enabled = (family, endpoint) => !AUDIT_ENDPOINTS.size || AUDIT_ENDPOINTS.has(`${family}:${endpoint.name}`);
  const claudeTasks=[]; for(const row of selected) for(const endpoint of claudeEndpoints) if(enabled('anthropic',endpoint)) claudeTasks.push({row,endpoint});
  const httpTasks=[]; for(const row of selected) for(const endpoint of openAiEndpoints) if(enabled('openai',endpoint)) httpTasks.push({row,endpoint});
  const claude=await mapLimit(claudeTasks,CLAUDE_CONCURRENCY,(x)=>claudeProbe(x.row,x.endpoint,env.FREEMODEL_CLAUDE_CODE_MODEL||'claude-opus-5'));
  const openai=await mapLimit(httpTasks,HTTP_CONCURRENCY,async(x)=>{
    let result=await openAiProbe(x.row,x.endpoint,env.FREEMODEL_GPT_MODEL||'gpt-5.6-sol','/v1/responses');
    if(['route_incompatible','model_unavailable'].includes(result.kind)&&[404,405].includes(result.status)){
      result=await openAiProbe(x.row,x.endpoint,env.FREEMODEL_GPT_MODEL||'gpt-5.6-sol','/v1/chat/completions');
    }
    return result;
  });
  const rows=[...claude,...openai];
  const summary={};
  for(const row of rows){const k=`${row.family}:${row.endpoint}`;summary[k]=summary[k]||{total:0,ok:0,kinds:{},latencies:[]};const s=summary[k];s.total++;if(row.ok){s.ok++;s.latencies.push(row.totalMs);}s.kinds[row.kind]=(s.kinds[row.kind]||0)+1;}
  for(const s of Object.values(summary)){s.latencies.sort((a,b)=>a-b);s.minMs=s.latencies.length?s.latencies[0]:null;s.maxMs=s.latencies.length?s.latencies.at(-1):null;s.avgMs=s.latencies.length?Math.round(s.latencies.reduce((a,b)=>a+b,0)/s.latencies.length):null;delete s.latencies;}
  const report={createdAt:new Date().toISOString(),nonDestructive:true,healthMutated:false,selectedKeys:selected.map(({id,keyClass,proxy})=>({id,keyClass,hasPinnedProxy:Boolean(proxy)})),summary,rows};
  fs.writeFileSync(OUT_FILE,JSON.stringify(report,null,2),{mode:0o600});
  console.log(JSON.stringify({out:OUT_FILE,selectedKeys:report.selectedKeys,summary},null,2));
}
main().catch((error)=>{console.error(safeOneLine(error.stack||error,1000));process.exit(1);});
