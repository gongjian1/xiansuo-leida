// ENScan_GO 适配器 —— 开源免费，补充「域名 / 公众号 / APP / 小程序」
// https://github.com/wgpsec/ENScan_GO
//
// 注意：ENScan_GO 本身不提供电话与邮箱。它的价值在于给出企业的 ICP 备案域名，
// 这些域名交给 website.mjs 去爬，才是零成本拿到商务联系方式的路径。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'http://127.0.0.1:31000';

/* ---------------- 探测本机是否具备 ENScan_GO ---------------- */
export function findBinary() {
  const names = process.platform === 'win32'
    ? ['enscan.exe', 'ENScan_GO.exe', 'enscan_go.exe']
    : ['enscan', 'ENScan_GO', 'enscan_go'];
  const dirs = [path.join(ROOT, 'bin'), ROOT, ...(process.env.PATH ?? '').split(path.delimiter)];
  for (const d of dirs) {
    if (!d) continue;
    for (const n of names) {
      try {
        const f = path.join(d, n);
        if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
      } catch { /* 路径不可读，跳过 */ }
    }
  }
  return null;
}

/** ENScan 的 API 服务是否已经起来（用户需自行执行 enscan --api） */
export async function apiAlive(timeout = 2500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(`${API}/api/info?name=test&output=true`, { signal: ctrl.signal });
    return r.status < 500;
  } catch { return false; }
  finally { clearTimeout(t); }
}

export async function status() {
  const binary = findBinary();
  const alive = await apiAlive();
  return {
    binary, alive,
    ready: alive,
    hint: alive ? 'ENScan API 已就绪'
      : binary ? '已找到程序，但 API 未启动：请运行  enscan --api'
        : '未安装。到 github.com/wgpsec/ENScan_GO 下载对应平台的可执行文件，放到本项目 bin/ 目录，然后运行 enscan -v 配置 Cookie，再运行 enscan --api',
  };
}

/* ---------------- 查询 ---------------- */
const pick = (obj, keys) => { for (const k of keys) if (obj?.[k] != null) return obj[k]; return undefined; };

/**
 * 查询一家企业的关联资产。
 * ENScan 不同数据源返回结构不完全一致，这里做宽松解析，取不到就返回空数组。
 */
export async function fetchAssets(name, { type = 'aqc', invest = 100, branch = false, timeout = 60000 } = {}) {
  const alive = await apiAlive();
  if (!alive) return { ok: false, error: 'ENScan API 未启动' };

  const qs = new URLSearchParams({
    name, type, invest: String(invest), branch: String(branch), output: 'true',
  });
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(`${API}/api/info?${qs}`, { signal: ctrl.signal });
    if (!r.ok) return { ok: false, error: `ENScan 返回 ${r.status}` };
    const data = await r.json();
    return { ok: true, ...normalize(data) };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'ENScan 查询超时' : e.message };
  } finally { clearTimeout(t); }
}

function normalize(data) {
  const domains = new Set(), wechat = [], apps = [], miniApps = [];

  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }

    // ICP 备案 → 域名
    const home = pick(node, ['homeSite', 'siteUrl', 'domain', 'webSite', 'site']);
    if (typeof home === 'string') {
      home.split(/[,;\s]+/).forEach(d => {
        const clean = d.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim().toLowerCase();
        if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(clean)) domains.add(clean);
      });
    }
    // 公众号
    const wxName = pick(node, ['wechatName', 'nickname', 'wxName']);
    const wxId = pick(node, ['wechatId', 'wxId', 'weChatId', 'username']);
    if (wxName || wxId) wechat.push({ name: wxName ?? '', id: wxId ?? '' });
    // APP
    const appName = pick(node, ['appName', 'name']);
    if (appName && (node.appLogo || node.appType || node.classify)) {
      apps.push({ name: appName, type: node.appType ?? node.classify ?? '' });
    }
    // 小程序
    if (node.wxAppName || node.miniName) miniApps.push({ name: node.wxAppName ?? node.miniName });

    Object.values(node).forEach(walk);
  };
  walk(data);

  const dedupe = (arr, key) => {
    const seen = new Set();
    return arr.filter(x => { const k = x[key]; if (!k || seen.has(k)) return false; seen.add(k); return true; });
  };

  return {
    domains: [...domains].slice(0, 25),
    wechat: dedupe(wechat, 'name').slice(0, 15),
    apps: dedupe(apps, 'name').slice(0, 15),
    miniApps: dedupe(miniApps, 'name').slice(0, 15),
  };
}
