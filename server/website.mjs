// 官网爬取引擎 —— 零成本采集商务合作联系方式
// 思路：官网首页 → 找「联系我们 / 商务合作 / 招商加盟」页 → 抽取电话/邮箱/地址/微信
import dns from 'node:dns/promises';
import net from 'node:net';
import * as cheerio from 'cheerio';
import iconv from 'iconv-lite';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

/* ---------------- 安全抓取：只允许公网地址，限制重定向次数和下载体积 ----------------
 * 这个服务可能对外开放，目标网址来自用户输入、高德、ENScan，不能让它去访问服务器自己
 * 或内网（127.0.0.1、云厂商元数据 100.100.100.200、10.x / 192.168.x 等）。
 */
export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)      // 运营商级 NAT，阿里云元数据 100.100.100.200 也在这里
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || b === 0));
  }
  const v = ip.toLowerCase();
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  return v === '::' || v === '::1' || v.startsWith('fe80') || v.startsWith('fc') || v.startsWith('fd');
}

async function assertPublicUrl(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只允许 http / https 网址');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map(x => x.address);
  if (!ips.length || ips.some(isPrivateIp)) throw new Error('不允许访问内网地址');
  return u;
}

/** 返回 { res, buf, finalUrl }；超过 maxBytes 的响应直接放弃（不会先整体读进内存） */
async function safeFetch(url, { signal, headers, maxBytes = 3e6, maxRedirects = 5 } = {}) {
  let cur = url;
  for (let i = 0; i <= maxRedirects; i++) {
    await assertPublicUrl(cur);
    const res = await fetch(cur, { signal, headers, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      cur = new URL(res.headers.get('location'), cur).href;
      res.body?.cancel().catch(() => {});
      continue;
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > maxBytes) { res.body?.cancel().catch(() => {}); return { res, buf: null, finalUrl: cur }; }
    const chunks = []; let size = 0;
    if (res.body) {
      for await (const c of res.body) {
        size += c.length;
        if (size > maxBytes) { res.body.cancel().catch(() => {}); return { res, buf: null, finalUrl: cur }; }
        chunks.push(c);
      }
    }
    return { res, buf: Buffer.concat(chunks), finalUrl: cur };
  }
  throw new Error('重定向次数过多');
}

/* ---------------- 联系页识别：权重越高越可能有商务联系人 ---------------- */
const PAGE_HINTS = [
  { w: 100, re: /(商务合作|business|bd|合作洽谈|战略合作)/i },
  { w: 95,  re: /(招商|加盟|代理商|经销商|渠道合作)/i },
  { w: 90,  re: /(联系我们|联系方式|contact|contactus|contact-us)/i },
  { w: 70,  re: /(关于我们|about|aboutus|about-us|公司简介)/i },
  { w: 60,  re: /(客服|服务支持|support|help)/i },
  { w: 50,  re: /(加入我们|join|招聘|careers)/i },
];

function pageScore(text, href) {
  const hay = `${text} ${href}`;
  for (const h of PAGE_HINTS) if (h.re.test(hay)) return h.w;
  return 0;
}

// 首页找不到入口时的兜底路径
const COMMON_PATHS = ['/contact', '/contact-us', '/contactus', '/about', '/about-us',
  '/lxwm', '/lianxi', '/gywm', '/contact.html', '/about.html'];

// www.a.com 与 a.com 视为同站
const reg = h => String(h).replace(/^www\./i, '').toLowerCase();

/* ---------------- 抽取规则 ---------------- */
const RE = {
  email: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
  // 400/800 热线、区号固话、手机
  hotline: /\b(?:400|800)[-\s]?\d{3}[-\s]?\d{4}\b/g,
  landline: /\b0\d{2,3}[-\s]?\d{7,8}(?:[-\s]?\d{1,5})?\b/g,
  mobile: /\b1[3-9]\d{9}\b/g,
  qq: /(?:QQ|qq)[^\d]{0,6}(\d{5,12})/g,
  wechat: /(?:微信|weixin|wechat|WX)[^一-龥a-zA-Z0-9]{0,6}([a-zA-Z0-9_-]{5,25})/g,
  address: /[一-龥]{2,8}(?:省|自治区)?[一-龥]{2,10}(?:市|自治州)[一-龥]{2,10}(?:区|县|市)[一-龥A-Za-z0-9#\-（）()]{4,50}(?:号|楼|层|室|座|大厦|中心|园区|广场|路|街)/g,
};

// 明显不是企业邮箱的
const JUNK_MAIL = /(example|test|demo|yourname|domain\.com|email\.com|@2x|\.png|\.jpg|\.gif|\.webp|sentry|wixpress)/i;

function uniq(arr) { return [...new Set(arr)]; }

// HTML → 纯文本：标签一律换成空格，保证相邻元素的文字不会粘连
function toText(html) {
  return decodeEntities(
    String(html)
      .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ');
}

// 部分站点会把 @ 写成 &#64; 来防爬，需要还原
function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"');
}

function extractFrom(text, host) {
  const emails = uniq((text.match(RE.email) ?? [])
    .map(s => s.trim().toLowerCase())
    .filter(s => !JUNK_MAIL.test(s) && s.length < 60));

  const phones = uniq([
    ...(text.match(RE.hotline) ?? []),
    ...(text.match(RE.landline) ?? []),
    ...(text.match(RE.mobile) ?? []),
  ].map(s => s.replace(/\s+/g, '')));

  const qq = uniq([...text.matchAll(RE.qq)].map(m => m[1]));
  const wechat = uniq([...text.matchAll(RE.wechat)].map(m => m[1]))
    .filter(w => !/^(https?|www|com|cn|index|share)$/i.test(w));
  const address = uniq((text.match(RE.address) ?? []).map(s => s.trim()))
    .filter(a => a.length >= 10).slice(0, 5);

  // 同域邮箱优先（company@qq.com 这类也保留，但排在后面）
  const rootDomain = String(host).replace(/^www\./, '');
  emails.sort((a, b) => {
    const sa = a.endsWith('@' + rootDomain) ? 1 : 0;
    const sb = b.endsWith('@' + rootDomain) ? 1 : 0;
    return sb - sa;
  });

  return { emails, phones, qq, wechat, address };
}

/* ---------------- 抓取（含编码嗅探、超时、体积上限） ---------------- */
async function fetchPage(url, timeout = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const { res, buf, finalUrl } = await safeFetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    });
    if (!res.ok || !buf) return null;
    const ct = res.headers.get('content-type') ?? '';
    if (!/text\/html|application\/xhtml/i.test(ct)) return null;

    // 编码嗅探：charset 头 → meta 标签 → 默认 utf-8
    let charset = (ct.match(/charset=([\w-]+)/i) ?? [])[1];
    if (!charset) {
      const head = buf.subarray(0, 2048).toString('latin1');
      charset = (head.match(/charset=["']?([\w-]+)/i) ?? [])[1];
    }
    charset = (charset ?? 'utf-8').toLowerCase();
    const html = /gb2312|gbk|gb18030/.test(charset)
      ? iconv.decode(buf, 'gb18030')
      : buf.toString('utf8');

    return { html, finalUrl };
  } catch { return null; }
  finally { clearTimeout(timer); }
}

/* ---------------- robots.txt：礼貌抓取 ---------------- */
const robotsCache = new Map();   // origin -> { rules, at }；6 小时过期，最多缓存 500 个站点
const ROBOTS_TTL = 6 * 3600 * 1000;
async function allowedByRobots(origin, pathname) {
  const cached = robotsCache.get(origin);
  if (!cached || Date.now() - cached.at > ROBOTS_TTL) {
    let rules = [];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const { res: r, buf } = await safeFetch(origin + '/robots.txt', {
        signal: ctrl.signal, headers: { 'User-Agent': UA }, maxBytes: 200000,
      });
      if (r.ok && buf) {
        const txt = buf.toString('utf8').slice(0, 40000);
        let active = false;
        for (const line of txt.split(/\r?\n/)) {
          const m = line.match(/^\s*(user-agent|disallow)\s*:\s*(.*)$/i);
          if (!m) continue;
          if (/user-agent/i.test(m[1])) active = ['*'].includes(m[2].trim());
          else if (active && m[2].trim()) rules.push(m[2].trim());
        }
      }
    } catch { /* 拿不到 robots 就按允许处理 */ }
    finally { clearTimeout(timer); }
    if (robotsCache.size >= 500) robotsCache.delete(robotsCache.keys().next().value);
    robotsCache.set(origin, { rules, at: Date.now() });
  }
  const { rules } = robotsCache.get(origin);
  return !rules.some(r => r !== '/' ? pathname.startsWith(r) : true);
}

/* ---------------- 主流程 ---------------- */
export async function crawlSite(rawUrl, { maxPages = 4, onLog } = {}) {
  let base;
  try {
    base = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : 'https://' + rawUrl);
  } catch { return { ok: false, error: '无效网址' }; }

  const log = m => onLog?.(m);
  const origin = base.origin;

  if (!(await allowedByRobots(origin, base.pathname))) {
    return { ok: false, error: 'robots.txt 不允许抓取' };
  }

  // 有些站点只有 www 解析（或反过来），首选地址打不开时换一种再试
  let home = await fetchPage(base.href);
  if (!home) {
    const alt = new URL(base.href);
    alt.hostname = /^www\./i.test(alt.hostname)
      ? alt.hostname.replace(/^www\./i, '')
      : 'www.' + alt.hostname;
    log?.(`${base.hostname} 无响应，改试 ${alt.hostname}`);
    home = await fetchPage(alt.href);
    if (home) base = alt;
  }
  if (!home) return { ok: false, error: '官网无法访问' };

  // 站点可能 301 到 www 或别的域，后续一律以「落地后的地址」为准
  const landed = new URL(home.finalUrl);
  const sameSite = h => reg(h) === reg(landed.hostname);
  log?.(`已打开官网 ${landed.hostname}`);

  const pages = [{ url: home.finalUrl, html: home.html, kind: '首页', score: 40 }];

  // 找联系类页面
  const $ = cheerio.load(home.html);
  const cands = [];
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') ?? '';
    const text = $(el).text().trim().slice(0, 40);
    if (/^(javascript:|#|mailto:|tel:)/i.test(href)) return;
    const s = pageScore(text, href);
    if (!s) return;
    try {
      const abs = new URL(href, home.finalUrl);
      if (!sameSite(abs.hostname)) return;          // 只抓同站
      abs.hash = '';
      cands.push({ url: abs.href, text: text || abs.pathname, score: s });
    } catch { /* 跳过坏链接 */ }
  });

  // 首页没给出联系入口时，试探常见路径
  if (!cands.length) {
    log?.('首页无联系入口，尝试常见路径');
    for (const p of COMMON_PATHS) {
      cands.push({ url: new URL(p, landed.origin).href, text: p, score: 75 });
    }
  }

  // 去重、按权重排序
  const seen = new Set([home.finalUrl]);
  const picked = cands
    .filter(c => !seen.has(c.url) && (seen.add(c.url), true))
    .sort((a, b) => b.score - a.score)
    .slice(0, maxPages);

  for (const c of picked) {
    await new Promise(r => setTimeout(r, 400));      // 限速，别把人家站点打疼
    const p = await fetchPage(c.url);
    if (!p) continue;
    pages.push({ url: c.url, html: p.html, kind: c.text, score: c.score });
    log?.(`已读取「${c.text}」`);
  }

  // 抽取并按来源页权重加权
  const merged = { emails: new Map(), phones: new Map(), qq: new Set(), wechat: new Set(), address: new Set() };
  for (const pg of pages) {
    // 用「标签换空格」而不是 cheerio 的 .text()：
    // .text() 会把相邻标签文字直接粘起来，导致 support@anker.com + Website => support@anker.comwebsite
    let text = toText(pg.html);
    // 很多站点的邮箱/电话只存在于 mailto:/tel: 属性里，正文并不出现
    const $$ = cheerio.load(pg.html);
    $$('a[href^="mailto:"],a[href^="tel:"]').each((_, el) => {
      const v = ($$(el).attr('href') ?? '').replace(/^(mailto:|tel:)/i, '').split('?')[0];
      // 页面里写坏的链接（如 "100%"）会让 decodeURIComponent 抛错，不能因此丢掉整个站点的结果
      try { text += ' ' + decodeURIComponent(v); } catch { text += ' ' + v; }
    });

    const got = extractFrom(text, landed.hostname);
    for (const e of got.emails) merged.emails.set(e, Math.max(merged.emails.get(e) ?? 0, pg.score));
    for (const p of got.phones) merged.phones.set(p, Math.max(merged.phones.get(p) ?? 0, pg.score));
    got.qq.forEach(x => merged.qq.add(x));
    got.wechat.forEach(x => merged.wechat.add(x));
    got.address.forEach(x => merged.address.add(x));
  }

  return {
    ok: true,
    site: landed.hostname,
    pagesRead: pages.length,
    emails: [...merged.emails.entries()].sort((a, b) => b[1] - a[1]).map(([v, w]) => ({ value: v, pageWeight: w })),
    phones: [...merged.phones.entries()].sort((a, b) => b[1] - a[1]).map(([v, w]) => ({ value: v, pageWeight: w })),
    qq: [...merged.qq].slice(0, 5),
    wechat: [...merged.wechat].slice(0, 5),
    address: [...merged.address].slice(0, 3),
  };
}
