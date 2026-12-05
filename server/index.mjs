// 本地服务：静态页 + REST + SSE 实时进度 + 导出
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { ENV } from './env.mjs';
import { createJob, stopJob, jobs, loadPersistedJobs, runningCount, flushAll, pruneCache } from './pipeline.mjs';
import { status as enscanStatus } from './enscan.mjs';
import { discover, getDistricts, AmapError } from './amap.mjs';
import { crawlSite } from './website.mjs';
import { SOURCE_LABEL } from './merge.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(ENV.PORT || 8787);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// 按字节收集再整体解码：以前按字符串拼接，中文被切在两个数据块中间时会变成乱码
const readBody = req => new Promise((resolve, reject) => {
  const chunks = []; let size = 0;
  req.on('data', c => {
    size += c.length;
    if (size > 8e6) { reject(new HttpError(413, '请求内容过大')); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    const b = Buffer.concat(chunks).toString('utf8');
    try { resolve(b ? JSON.parse(b) : {}); } catch { reject(new HttpError(400, '请求格式不正确')); }
  });
  req.on('error', reject);
});

/* ---------------- 按 IP 限频 ----------------
 * 程序只监听本机，经 nginx 反代进来，X-Real-IP 由 nginx 写入，外部伪造不了。
 * 限制的是会消耗高德额度 / 服务器资源的操作。 */
const rateHits = new Map();
function tooMany(req, bucket, max, windowMs = 60000) {
  const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');
  const key = `${bucket}|${ip}`;
  const now = Date.now();
  const arr = (rateHits.get(key) ?? []).filter(t => now - t < windowMs);
  if (arr.length >= max) { rateHits.set(key, arr); return true; }
  arr.push(now); rateHits.set(key, arr);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of rateHits) { const f = arr.filter(t => now - t < 120000); f.length ? rateHits.set(k, f) : rateHits.delete(k); }
}, 60000).unref();
const LIMIT_MSG = '操作太频繁了，请稍等一会儿再试';

/* ---------------- 防滥用：同时运行的任务数、同时进行的发现 ---------------- */
const MAX_RUNNING_JOBS = 2;
const MAX_DISCOVERS = 2;
let discovering = 0;

// CSV 公式注入：以 = + - @ 开头的单元格在 Excel 里会被当成公式执行，前面补一个单引号
const csvCell = v => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
};

/* ------------------------------ 导出 ------------------------------ */
const flat = lead => {
  const c = lead.contacts ?? {}; const p = lead.profile ?? {};
  const valid = (c.emails ?? []).filter(e => !e.negative);
  const bd = valid.filter(e => ['商务拓展', '合作洽谈', '招商加盟', '销售商机'].includes(e.tag));
  const src = (lead.sourcesUsed ?? []).map(s => SOURCE_LABEL[s] ?? s).join('+');
  const crossVerified = [...(c.phones ?? []), ...(c.emails ?? [])]
    .filter(x => (x.sources?.length ?? 0) > 1).length;
  return {
    '原始输入': lead.rawName ?? '',
    '企业名称': lead.name ?? '',
    '线索评分': lead.score?.total ?? '',
    '星级': '★'.repeat(lead.score?.stars ?? 0),
    '数据来源': src,
    '多源验证条数': crossVerified || '',
    '首选电话': c.phones?.[0]?.number ?? '',
    '电话类型': c.phones?.[0]?.tag ?? '',
    '电话来源': (c.phones?.[0]?.sources ?? []).map(s => SOURCE_LABEL[s] ?? s).join('+'),
    '全部电话': (c.phones ?? []).map(x => x.number).join(' / '),
    '商务邮箱': bd.map(e => e.address).join(' / '),
    '首选邮箱': valid[0]?.address ?? '',
    '邮箱类型': valid[0]?.tag ?? '',
    '全部有效邮箱': valid.map(e => e.address).join(' / '),
    '官网': (c.sites ?? []).find(s => s.official)?.url ?? '',
    '微信公众号': (c.wechat ?? []).map(w => w.name).filter(Boolean).join(' / '),
    'APP': (c.apps ?? []).map(a => a.name).filter(Boolean).join(' / '),
    '小程序': (c.miniApps ?? []).map(a => a.name).filter(Boolean).join(' / '),
    '官网微信号': (c.imWechat ?? []).join(' / '),
    '官网QQ': (c.imQQ ?? []).join(' / '),
    '地址': p.address ?? '',
    '所属区县': p.region ?? '',
    '采集时间': lead.collectedAt ? new Date(lead.collectedAt).toLocaleString('zh-CN') : '',
    '错误': lead.error ?? '',
  };
};

async function exportXlsx(res, job) {
  const rows = job.results.map(flat);
  const wb = new ExcelJS.Workbook();
  wb.creator = '企业商务线索雷达';
  const ws = wb.addWorksheet('商务线索', { views: [{ state: 'frozen', ySplit: 1 }] });
  const headers = Object.keys(rows[0] ?? flat({}));
  ws.columns = headers.map(h => ({
    header: h, key: h,
    width: ['地址', '全部有效邮箱', '全部电话', '商务邮箱'].includes(h) ? 38
      : ['企业名称', '官网'].includes(h) ? 28 : 14,
  }));
  ws.getRow(1).eachCell(c => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2544' } };
    c.alignment = { vertical: 'middle', horizontal: 'center' };
  });
  ws.getRow(1).height = 26;
  rows.forEach(r => ws.addRow(r));
  ws.eachRow((row, i) => {
    if (i === 1) return;
    row.alignment = { vertical: 'middle', wrapText: false };
    const rawScore = row.getCell('线索评分').value;
    if (rawScore === '' || rawScore == null) return;      // 采集失败的行不上色
    const s = Number(rawScore) || 0;
    const argb = s >= 80 ? 'FFE8F7EE' : s >= 65 ? 'FFF2F7FF' : s >= 48 ? 'FFFFFBEA' : 'FFFFF1F0';
    row.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } }; });
  });
  ws.autoFilter = { from: 'A1', to: { row: 1, column: headers.length } };

  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="leads-${job.id}.xlsx"`,
  });
  await wb.xlsx.write(res);
  res.end();
}

function exportCsv(res, job) {
  const rows = job.results.map(flat);
  const headers = Object.keys(rows[0] ?? flat({}));
  const csv = '﻿' + [headers.join(','), ...rows.map(r => headers.map(h => csvCell(r[h])).join(','))].join('\r\n');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="leads-${job.id}.csv"`,
  });
  res.end(csv);
}

/* ------------------------------ 路由 ------------------------------ */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  // 基础安全响应头
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // 页面只加载自己的脚本和样式；style 放行行内，是因为脚本生成的 HTML 里有 style 属性
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; "
    + "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");

  try {
    // 健康检查 / 配置状态
    if (p === '/api/health') {
      return json(res, 200, { ok: true, amap: Boolean(ENV.AMAP_KEY), port: PORT });
    }

    // ENScan_GO 就绪状态
    if (p === '/api/enscan/status') return json(res, 200, await enscanStatus());

    // 高德：是否已配置
    if (p === '/api/amap/status') {
      return json(res, 200, { hasKey: Boolean(ENV.AMAP_KEY) });
    }

    // 高德：企业发现（SSE 推进度，扫描一个城市要几十秒）
    if (p === '/api/discover' && req.method === 'POST') {
      if (tooMany(req, 'discover', 8)) return json(res, 429, { error: LIMIT_MSG });
      const body = await readBody(req);
      if (discovering >= MAX_DISCOVERS) return json(res, 429, { error: '正在扫描的任务太多了，请等当前扫描结束再试' });
      discovering++;
      res.on('close', () => { discovering = Math.max(0, discovering - 1); });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      const send = ev => { try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch { /* 已断开 */ } };
      let calls = 0, aborted = false;
      req.on('close', () => { aborted = true; });   // 用户关页面/取消 → 停止逐区扫描，别白烧配额
      try {
        const r = await discover({
          keyword: body.keyword, city: body.city,
          companyOnly: body.companyOnly !== false,
          byDistrict: body.byDistrict !== false,
          limit: Math.min(2000, Math.max(1, body.limit ?? 500)),
          shouldStop: () => aborted,
          onLog: m => send({ t: 'log', msg: m }),
          onCall: () => { calls++; if (calls % 3 === 0) send({ t: 'calls', calls }); },
        });
        if (!aborted) send({ t: 'done', result: r, calls });
      } catch (e) {
        if (!aborted) send({ t: 'error', message: e.message, code: e instanceof AmapError ? e.code : 'ERROR' });
      }
      return res.end();
    }

    // 单独试爬一个网站（用于「试爬官网」按钮）
    if (p === '/api/crawl' && req.method === 'POST') {
      if (tooMany(req, 'crawl', 20)) return json(res, 429, { error: LIMIT_MSG });
      const body = await readBody(req);
      if (!body.url || typeof body.url !== 'string' || body.url.length > 300) return json(res, 400, { error: '请提供有效网址' });
      const maxPages = Math.min(8, Math.max(1, Number(body.maxPages) || 4));
      return json(res, 200, await crawlSite(body.url, { maxPages }));
    }

    // 历史任务列表（最近 100 个，新的在前）
    if (p === '/api/jobs' && req.method === 'GET') {
      const BD = ['商务拓展', '合作洽谈', '招商加盟', '销售商机'];
      const list = [...jobs.values()]
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 100)
        .map(j => {
          let phones = 0, mails = 0;
          for (const l of j.results ?? []) {
            phones += l.contacts?.phones?.length ?? 0;
            mails += (l.contacts?.emails ?? []).filter(e => BD.includes(e.tag)).length;
          }
          const names = (j.results ?? []).map(l => l.name || l.rawName).filter(Boolean);
          return {
            id: j.id, createdAt: j.createdAt ?? 0, status: j.status,
            total: j.total ?? 0, done: j.done ?? 0, ok: j.ok ?? 0, failed: j.failed ?? 0,
            webPages: j.webPages ?? 0,
            phones, mails,
            sources: [(j.results ?? []).some(l => l.sourcesUsed?.includes('amap')) && '高德',
              j.options?.useWeb && '官网', j.options?.useEnscan && 'ENScan'].filter(Boolean),
            names: names.slice(0, 3),
          };
        });
      return json(res, 200, { jobs: list });
    }

    // 新建采集任务
    if (p === '/api/jobs' && req.method === 'POST') {
      if (tooMany(req, 'jobs', 8)) return json(res, 429, { error: LIMIT_MSG });
      const body = await readBody(req);
      const names = Array.isArray(body.names) ? body.names : [];
      if (!names.length) return json(res, 400, { error: '请提供至少一个企业名称' });
      if (names.length > 2000) return json(res, 400, { error: '单次最多 2000 家，请分批' });
      if (runningCount() >= MAX_RUNNING_JOBS)
        return json(res, 429, { error: `已有 ${MAX_RUNNING_JOBS} 个任务在运行，请等其中一个结束再开始新的` });
      const job = createJob({ names, options: body.options, seeds: Array.isArray(body.seeds) ? body.seeds : [] });
      if (!job) return json(res, 400, { error: '没有有效的企业名称（单个名称不能超过 100 字）' });
      return json(res, 200, { id: job.id, total: job.total });
    }

    // 任务快照
    const mJob = p.match(/^\/api\/jobs\/([a-f0-9]+)$/);
    if (mJob && req.method === 'GET') {
      const job = jobs.get(mJob[1]);
      if (!job) return json(res, 404, { error: '任务不存在' });
      return json(res, 200, {
        id: job.id, createdAt: job.createdAt ?? 0, status: job.status, total: job.total, done: job.done,
        ok: job.ok, failed: job.failed, cached: job.cached,
        webPages: job.webPages, enscanCalls: job.enscanCalls,
        results: job.results,
      });
    }

    // SSE 实时进度
    const mStream = p.match(/^\/api\/jobs\/([a-f0-9]+)\/stream$/);
    if (mStream) {
      const job = jobs.get(mStream[1]);
      if (!job) return json(res, 404, { error: '任务不存在' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      const send = ev => { try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch { /* 已断开 */ } };
      job.events.slice(-200).forEach(send);
      // 任务已结束时（含重启后恢复的历史任务），立刻补发一条终态，晚连接的客户端才能收尾
      if (job.status !== 'running') {
        send({ t: 'status', status: job.status, total: job.total, ok: job.ok, failed: job.failed });
      }
      job.listeners.add(send);
      const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 15000);
      req.on('close', () => { clearInterval(hb); job.listeners.delete(send); });
      return;
    }

    // 停止
    const mStop = p.match(/^\/api\/jobs\/([a-f0-9]+)\/stop$/);
    if (mStop && req.method === 'POST') {
      const job = stopJob(mStop[1]);
      return json(res, job ? 200 : 404, job ? { ok: true } : { error: '任务不存在' });
    }

    // 导出
    const mExp = p.match(/^\/api\/jobs\/([a-f0-9]+)\/export\.(xlsx|csv|json)$/);
    if (mExp) {
      const job = jobs.get(mExp[1]);
      if (!job) return json(res, 404, { error: '任务不存在' });
      if (mExp[2] === 'xlsx') return exportXlsx(res, job);
      if (mExp[2] === 'csv') return exportCsv(res, job);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="leads-${job.id}.json"`,
      });
      return res.end(JSON.stringify(job.results, null, 1));
    }

    // 静态资源
    let file = p === '/' ? '/index.html' : p;
    try { file = decodeURIComponent(file); } catch { res.writeHead(400); return res.end('bad request'); }
    const abs = path.join(PUBLIC, path.normalize(file).replace(/^([/\\])+/, ''));
    // 用「目录 + 分隔符」判断，否则 /opt/x/public-secret 也会通过 startsWith('/opt/x/public')
    if (abs !== PUBLIC && !abs.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('forbidden'); }
    const st = fs.existsSync(abs) ? fs.statSync(abs) : null;
    if (st?.isFile()) {
      // ETag：文件没变就回 304，不用每次重新下载几十 KB 的脚本和样式
      const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
      const headers = {
        'Content-Type': MIME[path.extname(abs)] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache', ETag: etag,
      };
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
      res.writeHead(200, { ...headers, 'Content-Length': st.size });
      return fs.createReadStream(abs).pipe(res);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  } catch (e) {
    // 参数错误给明确提示，其余错误只写日志，不把内部信息返回给访问者
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    console.error('[error]', req.method, p, e);
    if (!res.headersSent) json(res, 500, { error: '服务器内部错误，请稍后再试' });
    else res.end();
  }
});

const restored = loadPersistedJobs();   // 重启后恢复历史任务，导出/查看不丢
const pruned = pruneCache();            // 清掉已过期的企业缓存（25 天），不碰任务结果

// 服务重启 / 停止前，把还在跑的任务标成已停止并落盘（落盘是节流的，不做这步会丢最后几秒的结果）
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { try { flushAll(); } finally { process.exit(0); } });
}
// 单个请求里没捕获的异常不要让整个服务挂掉
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e));

// 只监听本机：对外由 nginx 反代并提供 HTTPS，不能让别人绕过它直接用 HTTP 访问这个端口
const HOST = ENV.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => {
  console.log(`\n  企业商务线索雷达  已启动`);
  console.log(`  →  http://localhost:${PORT}`);
  if (pruned) console.log(`  已清理 ${pruned} 个过期缓存`);
  if (restored) console.log(`  已恢复 ${restored} 个历史任务`);
  console.log('');
  if (!ENV.AMAP_KEY) console.log('  提示：没有配置高德 Key（AMAP_KEY），「发现企业」暂时不能用，官网爬取照常可用。\n  申请方法见 README。\n');
});
