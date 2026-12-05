// 批量采集流水线：并发调度 / 断点续跑 / 实时进度推送
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { scoreLead, bestChannel } from './classify.mjs';
import { crawlSite } from './website.mjs';
import { fetchAssets } from './enscan.mjs';
import { mergeContacts, pickOfficialSite } from './merge.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const CACHE = path.join(DATA, 'cache');
fs.mkdirSync(CACHE, { recursive: true });

export class LeadError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

/* ---------------- 本地缓存：同一家公司 25 天内不重复抓取 ---------------- */
const cacheKey = n => crypto.createHash('md5').update(n).digest('hex').slice(0, 16);
const CACHE_TTL = 25 * 24 * 3600 * 1000;

function readCache(name) {
  const f = path.join(CACHE, cacheKey(name) + '.json');
  if (!fs.existsSync(f)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (Date.now() - j._cachedAt > CACHE_TTL) return null;
    return j;
  } catch { return null; }
}
/** 清理已过期的缓存文件（只动 cache 目录，不碰任务结果）。返回清理数量。 */
export function pruneCache() {
  let n = 0;
  try {
    for (const f of fs.readdirSync(CACHE)) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(CACHE, f);
      try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Date.now() - (j._cachedAt ?? 0) > CACHE_TTL) { fs.unlinkSync(file); n++; }
      } catch {
        try { fs.unlinkSync(file); n++; } catch { /* 清不掉就算了 */ }   // 损坏的缓存文件
      }
    }
  } catch { /* 目录不存在 */ }
  return n;
}

// 缓存键要带上「用了哪些数据源」：只开 ENScan 跑过一次后，再开官网爬取不能读到那份不完整的旧结果
function cacheName(opt, name, seed) {
  const flags = [opt.useWeb, opt.useEnscan, Boolean(seed)].map(v => (v ? 1 : 0)).join('');
  return `${name}|${flags}`;
}

function writeCache(name, obj) {
  try {
    fs.writeFileSync(path.join(CACHE, cacheKey(name) + '.json'),
      JSON.stringify({ ...obj, _cachedAt: Date.now() }), 'utf8');
  } catch { /* 缓存失败不影响主流程 */ }
}

/* ---------------- 任务注册表 ---------------- */
export const jobs = new Map();
const MAX_JOBS = 200;

// 内存里任务过多时，驱逐最老的已结束任务（正在跑的不动）
function evictOld() {
  if (jobs.size <= MAX_JOBS) return;
  const done = [...jobs.values()].filter(j => j.status !== 'running')
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  for (const j of done.slice(0, jobs.size - MAX_JOBS)) jobs.delete(j.id);
}

// 服务重启后，把磁盘上的历史任务读回内存，让导出/查看仍可用
export function loadPersistedJobs() {
  let n = 0;
  try {
    for (const f of fs.readdirSync(DATA)) {
      if (!/^job-.*\.json$/.test(f)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
        if (!j.id || jobs.has(j.id)) continue;
        jobs.set(j.id, {
          ...j,
          // 重启前还在跑的任务，重启后不会继续跑，标成「已停止」，别一直显示进行中
          status: j.status === 'running' ? 'stopped' : j.status,
          done: j.done ?? j.total ?? (j.results?.length ?? 0),
          cached: j.cached ?? 0, webPages: j.webPages ?? 0, enscanCalls: j.enscanCalls ?? 0,
          phoneCount: j.phoneCount ?? 0, mailCount: j.mailCount ?? 0, crossCount: j.crossCount ?? 0,
          seedMap: new Map(), events: [], listeners: new Set(),
          _stop: false, _restored: true,
        });
        n++;
      } catch { /* 跳过损坏文件 */ }
    }
  } catch { /* 无 data 目录 */ }
  return n;
}

function emit(job, event) {
  job.events.push(event);
  if (job.events.length > 4000) job.events.splice(0, 2000);
  for (const send of job.listeners) { try { send(event); } catch { /* 客户端已断开 */ } }
}

const strList = (v, max, len) => (Array.isArray(v) ? v : []).map(x => String(x).slice(0, len)).filter(Boolean).slice(0, max);

export function createJob({ names, options = {}, seeds = [] }) {
  const id = crypto.randomBytes(6).toString('hex');
  // 清洗名单：去掉控制字符、空白，超长的名称（>100 字）一律丢弃，去重
  const cleaned = [...new Set(names
    .map(n => String(n).replace(/[\u0000-\u001f\u007f]/g, '').trim())
    .filter(n => n && n.length <= 100))];
  if (!cleaned.length) return null;
  // 高德发现阶段已经拿到的电话/地址/网址，按企业名索引，后面并入结果（只保留名单里有的，字段做长度限制）
  const seedMap = new Map();
  const inList = new Set(cleaned);
  for (const s of seeds.slice(0, 3000)) {
    const name = String(s?.name ?? '').trim();
    if (!name || !inList.has(name)) continue;
    seedMap.set(name, {
      name,
      phones: strList(s.phones, 10, 40),
      emails: strList(s.emails, 5, 100),
      website: String(s.website ?? '').trim().slice(0, 200),
      rawAddress: String(s.rawAddress ?? '').slice(0, 200),
      district: String(s.district ?? '').slice(0, 40),
    });
  }
  const job = {
    id,
    createdAt: Date.now(),
    status: 'running',           // running | done | stopped | error
    options: {
      concurrency: Math.min(6, Math.max(1, options.concurrency ?? 3)),
      useCache: options.useCache !== false,
      // 数据源开关（高德带来的信息只要有就会用上，不需要开关）
      useWeb: options.useWeb !== false,
      useEnscan: options.useEnscan === true,
      webMaxPages: Math.min(8, Math.max(1, options.webMaxPages ?? 4)),
    },
    total: cleaned.length,
    seedMap,
    done: 0, ok: 0, failed: 0, cached: 0, webPages: 0, enscanCalls: 0,
    phoneCount: 0, mailCount: 0, crossCount: 0,
    results: [],
    events: [],
    listeners: new Set(),
    _stop: false,
  };
  jobs.set(id, job);
  evictOld();
  run(job, cleaned);
  return job;
}

// 商务价值邮箱标签（与前端保持一致），用于运行中实时统计
const BD_TAGS = ['商务拓展', '合作洽谈', '招商加盟', '销售商机'];
function tally(job, lead) {
  const c = lead.contacts || {};
  job.phoneCount += c.phones?.length || 0;
  job.mailCount += (c.emails || []).filter(e => BD_TAGS.includes(e.tag)).length;
  job.crossCount += [...(c.phones || []), ...(c.emails || [])].filter(x => (x.sources?.length || 0) > 1).length;
}

export function stopJob(id) {
  const job = jobs.get(id);
  // 只停还在跑的任务：对已完成的任务点停止，不能把「已完成」改成「已停止」
  if (job && job.status === 'running') {
    job._stop = true; job.status = 'stopped';
    emit(job, { t: 'status', status: 'stopped' });
    persist(job, true);
  }
  return job;
}

export const runningCount = () => [...jobs.values()].filter(j => j.status === 'running').length;

/** 服务退出前调用：把还在跑的任务标成已停止并落盘，已采到的数据不丢 */
export function flushAll() {
  for (const j of jobs.values()) {
    if (j.status === 'running') { j._stop = true; j.status = 'stopped'; }
    if (!j._restored || j._persistTimer) persist(j, true);
  }
}

/* ---------------- 单家公司的采集 ---------------- */

// 名单里直接填的官网域名 / 网址：anker.com、www.dji.com、https://xxx.cn/contact
function asDomain(name) {
  const s = String(name).trim();
  return /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/\S*)?$/i.test(s) ? s : null;
}

async function collectOne(job, rawName) {
  const log = (level, msg) => emit(job, { t: 'log', level, name: rawName, msg, ts: Date.now() });

  const opt = job.options;
  // 高德发现阶段带过来的电话/地址/网址（小微企业常常只有这里有）
  const seed = job.seedMap?.get(rawName) ?? null;
  const ckey = cacheName(opt, rawName, seed);

  if (opt.useCache) {
    const hit = readCache(ckey);
    if (hit) { job.cached++; log('cache', '命中本地缓存（25 天内采过）'); return { ...hit, fromCache: true }; }
  }

  const domain = asDomain(rawName);
  let enscanAssets = null, webResult = null, webError = '';

  /* ---------- 渠道一：ENScan_GO（开源免费，拿备案域名 / 公众号 / APP） ---------- */
  if (opt.useEnscan && !domain) {
    const r = await fetchAssets(rawName);
    if (r.ok) {
      enscanAssets = r;
      job.enscanCalls++;
      log('info', `ENScan：${r.domains.length} 域名 / ${r.wechat.length} 公众号 / ${r.apps.length} APP`);
    } else {
      log('warn', `ENScan 跳过：${r.error}`);
    }
  }

  /* ---------- 渠道二：官网爬取（完全免费） ---------- */
  if (opt.useWeb) {
    const target = domain ?? pickOfficialSite(seed, enscanAssets);
    if (!target) {
      log('warn', '没有官网地址可爬（名单里可以直接填官网域名，或开启 ENScan 获取备案域名）');
    } else {
      const r = await crawlSite(target, {
        maxPages: opt.webMaxPages,
        onLog: m => log('web', m),
      });
      if (r.ok) {
        webResult = r;
        job.webPages += r.pagesRead;
        log('info', `官网：${r.pagesRead} 页 · ${r.phones.length} 电话 / ${r.emails.length} 邮箱`);
      } else {
        webError = r.error;
        log('warn', `官网爬取失败：${r.error}`);
      }
    }
  }

  // 高德只给了地址没给电话时，也保留这条线索（至少有地址可上门/查证），不当空结果丢弃
  const hasSeed = Boolean(seed && (seed.phones.length || seed.emails.length || seed.website || seed.rawAddress));
  if (!webResult && !enscanAssets && !hasSeed) {
    // 名单里填的是域名、只是官网没打开：直接说官网的问题，比「所有数据源均未取得结果」好懂
    throw new LeadError(webError ? `官网爬取失败：${webError}` : '所有数据源均未取得结果', 'EMPTY');
  }

  /* ---------- 融合 + 评分 ---------- */
  const contacts = mergeContacts({ web: webResult, enscan: enscanAssets, amap: seed });
  const profile = {
    address: seed?.rawAddress || webResult?.address?.[0] || '',
    region: seed?.district || '',
  };

  const lead = {
    rawName, name: rawName, contacts, profile,
    sourcesUsed: [webResult && 'web', enscanAssets && 'enscan', hasSeed && 'amap'].filter(Boolean),
  };
  lead.score = scoreLead(lead);
  lead.best = bestChannel(contacts);
  lead.collectedAt = Date.now();

  const ne = contacts.emails.filter(e => !e.negative).length;
  const cross = contacts.phones.filter(p => p.sources.length > 1).length
    + contacts.emails.filter(e => e.sources.length > 1).length;
  log('ok', `完成 · ${contacts.phones.length} 电话 / ${ne} 有效邮箱`
    + (cross ? ` · ${cross} 条多源验证` : '') + ` · 评分 ${lead.score.total}`);

  writeCache(ckey, lead);
  return lead;
}

/* ---------------- 并发调度 ---------------- */
async function run(job, names) {
  emit(job, { t: 'status', status: 'running', total: job.total });
  let cursor = 0;

  const worker = async () => {
    while (!job._stop) {
      const i = cursor++;
      if (i >= names.length) return;
      const name = names[i];
      emit(job, { t: 'start', name, index: i });
      try {
        const r = await collectOne(job, name);
        job.results.push(r); job.ok++; tally(job, r);
      } catch (e) {
        job.failed++;
        const code = e instanceof LeadError ? e.code : 'ERROR';
        job.results.push({ rawName: name, error: e.message, code });
        emit(job, { t: 'log', level: 'error', name, msg: `失败：${e.message}`, ts: Date.now() });
      } finally {
        job.done++;
        emit(job, {
          t: 'progress', done: job.done, total: job.total, ok: job.ok, failed: job.failed,
          cached: job.cached, webPages: job.webPages, enscanCalls: job.enscanCalls,
          phones: job.phoneCount, mails: job.mailCount, cross: job.crossCount,
        });
        persist(job);   // 边跑边落盘，进程中途被杀也不丢已采数据
      }
    }
  };

  await Promise.all(Array.from({ length: job.options.concurrency }, worker));
  if (job.status === 'running') {
    job.status = 'done';
    emit(job, { t: 'status', status: 'done', total: job.total, ok: job.ok, failed: job.failed });
  }
  persist(job, true);
}

/* ---------------- 结果落盘 ---------------- */
// 节流：最多每 1.5 秒写一次盘（force 时立即写）。
// 每完成一家就把全部结果整份重写一遍的话，2000 家时总写入量是平方级，会把服务卡住。
// 先写临时文件再改名，进程中途被杀也不会留下写了一半的坏文件。
const PERSIST_GAP = 1500;
function persist(job, force = false) {
  const now = Date.now();
  if (!force && now - (job._lastPersist ?? 0) < PERSIST_GAP) {
    if (!job._persistTimer) {
      job._persistTimer = setTimeout(() => { job._persistTimer = null; persist(job, true); }, PERSIST_GAP);
      job._persistTimer.unref?.();
    }
    return;
  }
  if (job._persistTimer) { clearTimeout(job._persistTimer); job._persistTimer = null; }
  job._lastPersist = now;
  try {
    const file = path.join(DATA, `job-${job.id}.json`);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({
      id: job.id, createdAt: job.createdAt, status: job.status,
      total: job.total, done: job.done, ok: job.ok, failed: job.failed, cached: job.cached,
      webPages: job.webPages, enscanCalls: job.enscanCalls,
      phoneCount: job.phoneCount, mailCount: job.mailCount, crossCount: job.crossCount,
      options: job.options, results: job.results,
    }), 'utf8');
    fs.renameSync(tmp, file);
  } catch { /* ignore */ }
}
