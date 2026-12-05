// 多源融合：高德（地图上登记的电话 / 网址）+ 官网爬取 + ENScan_GO（ICP 备案域名）
// 同一个电话/邮箱可能来自多个渠道，多源交叉验证过的线索更可信，排在前面。
import { classifyEmail, classifyPhone } from './classify.mjs';

export const SOURCE_LABEL = { web: '官网', enscan: 'ENScan', amap: '高德' };

const normPhone = s => String(s ?? '').replace(/[\s()（）]/g, '');
const normMail = s => String(s ?? '').trim().toLowerCase();
const normSite = s => String(s ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
const bareHost = s => s.split('/')[0].replace(/^www\./, '');
// a.com 和 www.a.com、shop.a.com 算同一个站
const sameSite = (a, b) => {
  const x = bareHost(a); const y = bareHost(b);
  return x === y || x.endsWith('.' + y) || y.endsWith('.' + x);
};

/**
 * 把各渠道的原始结果合并成统一的 contacts 结构。
 * @param {object} parts { web?, enscan?, amap? }
 */
export function mergeContacts({ web, enscan, amap }) {
  const phoneMap = new Map();   // number -> { ...classified, sources:Set }
  const mailMap = new Map();
  const siteMap = new Map();

  const addPhone = (raw, src, pageWeight) => {
    const k = normPhone(raw);
    if (!k) return;
    const hit = phoneMap.get(k);
    if (hit) { hit.sources.add(src); if (pageWeight) hit.pageWeight = Math.max(hit.pageWeight ?? 0, pageWeight); }
    else phoneMap.set(k, { ...classifyPhone(k), sources: new Set([src]), ...(pageWeight ? { pageWeight } : {}) });
  };
  const addMail = (raw, src, pageWeight) => {
    const k = normMail(raw);
    if (!k.includes('@')) return;
    const hit = mailMap.get(k);
    if (hit) { hit.sources.add(src); if (pageWeight) hit.pageWeight = Math.max(hit.pageWeight ?? 0, pageWeight); }
    else mailMap.set(k, { address: k, ...classifyEmail(k), sources: new Set([src]), ...(pageWeight ? { pageWeight } : {}) });
  };
  const addSite = (raw, src, extra = {}) => {
    const k = normSite(raw);
    if (!k) return;
    const hit = [...siteMap.keys()].find(u => sameSite(u, k));
    if (hit) {
      const s = siteMap.get(hit);
      s.sources.add(src);
      if (extra.official) s.official = true;
      if (extra.icp) s.icp = true;
    } else {
      siteMap.set(k, { url: k, desc: '', official: false, icp: false, ...extra, sources: new Set([src]) });
    }
  };

  /* ---- 官网爬取 ---- */
  if (web?.site) addSite(web.site, 'web', { desc: '官网', official: true });
  for (const p of web?.phones ?? []) addPhone(p.value, 'web', p.pageWeight);
  for (const e of web?.emails ?? []) addMail(e.value, 'web', e.pageWeight);

  /* ---- 高德 POI：小微企业往往只有这里有电话，务必保留 ---- */
  for (const p of amap?.phones ?? []) addPhone(p, 'amap');
  for (const e of amap?.emails ?? []) addMail(e, 'amap');
  if (amap?.website) addSite(amap.website, 'amap', { desc: '高德登记的网址', official: true });

  /* ---- ENScan：ICP 备案域名并入站点 ---- */
  for (const d of enscan?.domains ?? []) addSite(d, 'enscan', { desc: 'ICP 备案域名', icp: true });

  const out = a => a.map(x => ({ ...x, sources: [...x.sources] }));

  // 多个渠道都找到的、出现在「商务合作/联系我们」这类页面上的，往上提
  const rank = x => (x.score ?? 0)
    + (x.sources.size > 1 ? 12 : 0)                 // 多源交叉验证
    + ((x.pageWeight ?? 0) >= 90 ? 8 : 0);          // 出现在商务/联系页

  return {
    phones: out([...phoneMap.values()].sort((a, b) => rank(b) - rank(a))),
    emails: out([...mailMap.values()].sort((a, b) => rank(b) - rank(a))),
    sites: out([...siteMap.values()].sort((a, b) => (b.official ? 1 : 0) - (a.official ? 1 : 0))),
    wechat: enscan?.wechat ?? [],
    apps: enscan?.apps ?? [],
    miniApps: enscan?.miniApps ?? [],
    imWechat: web?.wechat ?? [],
    imQQ: web?.qq ?? [],
    webAddress: web?.address ?? [],
  };
}

/** 没有现成域名时，从高德登记的网址、ENScan 的备案域名里挑一个交给官网爬取 */
export function pickOfficialSite(seed, enscanAssets) {
  if (seed?.website) return seed.website;
  return (enscanAssets?.domains ?? [])[0] ?? null;
}
