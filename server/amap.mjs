// 高德地图 POI 发现 —— 解决「从零找到企业名单」这一步
//
// 重要事实（实测）：高德的电话字段对「门店类」商家覆盖率很高（餐饮约 96%），
// 但对写字楼里的 B2B 公司企业几乎为空（跨境电商类目 0/25，贸易公司 1/25）。
// 所以本模块的定位是「发现企业名单 + 地址」，电话只是顺带；
// 工厂、门店、餐饮这类靠线下吃饭的行业，高德一个源往往就够了。
import { ENV } from './env.mjs';

const BASE = 'https://restapi.amap.com/v3';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 高德单次查询最多翻到第 9 页（约 225 条），按区县切分可突破这个上限
const MAX_PAGE = 9;
const PAGE_SIZE = 25;
const PAGE_CAP = MAX_PAGE * PAGE_SIZE;

export class AmapError extends Error {
  constructor(msg, code) { super(msg); this.code = code; }
}

async function call(path, params) {
  const key = ENV.AMAP_KEY;
  if (!key) throw new AmapError('未配置 AMAP_KEY', 'NO_KEY');
  const qs = new URLSearchParams({ ...params, key });
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(`${BASE}/${path}?${qs}`, { signal: ctrl.signal });
    const j = await r.json();
    if (j.status !== '1') {
      const info = j.info ?? '未知错误';
      if (/KEY|key/i.test(info)) throw new AmapError(`高德 Key 异常：${info}`, 'AUTH');
      if (/QUOTA|LIMIT|限/i.test(info)) throw new AmapError(`高德配额或频率受限：${info}`, 'QUOTA');
      throw new AmapError(`高德返回：${info}`, 'API');
    }
    return j;
  } catch (e) {
    if (e instanceof AmapError) throw e;
    throw new AmapError(e.name === 'AbortError' ? '高德请求超时，请稍后再试' : `高德请求失败：${e.message}`, 'NETWORK');
  } finally { clearTimeout(t); }
}

/* ---------------- 行政区划：选对城市，并拿到下辖区县的 adcode ---------------- */
// 直辖市：北京 / 天津 / 上海 / 重庆。高德把它们放在「省 → 城区 → 区」三层里，区在第三层
const MUNICIPALITIES = new Set(['110000', '120000', '310000', '500000']);

// 「中山」会同时匹配到大连的中山区和广东的中山市，「朝阳」「长沙」「吉安」也一样。
// 以前直接取返回的第一条，会搜到别的城市去。这里按「名称贴近程度 + 行政层级」打分，优先选城市。
function rankDistrict(d, kw) {
  let s = 0;
  if (d.name === kw) s += 100;
  else if (['市', '区', '县'].some(suf => d.name === kw + suf)) s += 90;
  else if (d.name.startsWith(kw)) s += 40;
  s += { city: 30, province: 25, district: 10 }[d.level] ?? 0;
  return s;
}

// 注意：place/text 的 city 参数传「南山区」这种名字会查不到，必须传 adcode
export async function getDistricts(cityName) {
  const kw = String(cityName ?? '').trim();
  if (!kw) throw new AmapError('请填写城市', 'BAD_ARG');
  if (kw.length > 30) throw new AmapError('城市名太长了，请只填城市名，比如「东莞」', 'BAD_ARG');

  const j = await call('config/district', { keywords: kw, subdistrict: '2', extensions: 'base' });
  const list = (j.districts ?? []).filter(d => ['province', 'city', 'district'].includes(d.level));
  if (!list.length) throw new AmapError(`未找到城市「${kw}」，请检查名称（只填城市名，比如「东莞」）`, 'NOT_FOUND');

  const city = [...list].sort((a, b) => rankDistrict(b, kw) - rankDistrict(a, kw))[0];

  let subs;
  if (city.level === 'province') {
    if (!MUNICIPALITIES.has(String(city.adcode))) {
      throw new AmapError(`「${city.name}」是省份，请填写具体城市，比如「广州」「东莞」`, 'BAD_ARG');
    }
    subs = (city.districts ?? []).flatMap(c => c.districts ?? []).filter(d => d.level === 'district');
  } else {
    subs = (city.districts ?? []).filter(d => d.level === 'district');
  }
  return {
    name: city.name,
    adcode: city.adcode,
    districts: subs.map(d => ({ name: d.name, adcode: d.adcode })),
  };
}

/* ---------------- 判断一条 POI 像不像「企业」 ---------------- */
const COMPANY_RE = /(有限公司|股份公司|集团|有限责任公司|合伙企业|研究院|研究所|事务所|工厂|厂$|科技|贸易|实业|商行|经营部|工作室|中心$|门店|店$)/;
const NOISE_RE = /(地铁站|公交站|停车场|出入口|公厕|派出所|居委会|社区服务|卫生间|ATM|自动售|快递柜|充电站|加油站)/;

function looksLikeCompany(p) {
  if (NOISE_RE.test(p.name)) return false;
  if (/公司企业/.test(p.type ?? '')) return true;
  return COMPANY_RE.test(p.name);
}

/** 名称是否是完整的工商登记名（带「有限公司」这类后缀），界面上可以只看这些 */
const FULL_NAME_RE = /(有限公司|有限责任公司|股份有限公司|集团有限公司|合伙企业|个人独资企业)$/;

// 高德没有值的字段会返回空数组 []，有值时是字符串，多个值用分号隔开
const listOf = v => (Array.isArray(v) ? v.join(';') : String(v ?? ''))
  .split(/[;,；，\s]+/).map(s => s.trim()).filter(Boolean);

function normalizePoi(p, districtName) {
  const tel = String(p.tel ?? '').trim();
  return {
    id: p.id,
    name: String(p.name ?? '').trim(),
    address: [p.pname, p.cityname, p.adname, p.address].filter(Boolean).join('') || (p.address ?? ''),
    rawAddress: p.address ?? '',
    // 高德的 tel 可能是 "0755-1234567;13800138000" 这种多号码串（空值时是空数组）
    phones: tel ? tel.split(/[;,；，]/).map(s => s.trim()).filter(Boolean) : [],
    // 商家在高德登记的网址、邮箱（大多数为空；有网址的，采集时会交给官网爬取）
    website: listOf(p.website)[0] ?? '',
    emails: listOf(p.email).filter(e => e.includes('@')).slice(0, 5),
    type: p.type ?? '',
    district: p.adname || districtName || '',
    city: p.cityname ?? '',
    location: p.location ?? '',
    isFullName: FULL_NAME_RE.test(String(p.name ?? '').trim()),
  };
}

/* ---------------- 单个区域的分页拉取 ---------------- */
// 返回 { list, truncated, quota }：
//   truncated —— 这个区域的匹配总数超过了高德单次查询能翻到的上限（225 条），结果可能没取全
//   quota     —— 翻页中途配额用完，保留已取到的部分，不要整个丢掉
async function scanArea({ keyword, adcode, types, onCall, districtName }) {
  const out = [];
  let total = 0;
  for (let page = 1; page <= MAX_PAGE; page++) {
    let j;
    try {
      j = await call('place/text', {
        keywords: keyword, city: adcode, citylimit: 'true',
        offset: String(PAGE_SIZE), page: String(page), extensions: 'all',
        ...(types ? { types } : {}),
      });
    } catch (e) {
      if (e.code === 'QUOTA' && out.length) return { list: out, truncated: true, quota: e.message };
      throw e;
    }
    onCall?.();
    if (page === 1) total = Number(j.count) || 0;
    const pois = j.pois ?? [];
    out.push(...pois.map(p => normalizePoi(p, districtName)));
    if (pois.length < PAGE_SIZE) break;     // 最后一页
    await sleep(220);                        // 控制频率，别撞高德的 QPS 限制
  }
  return { list: out, truncated: total > PAGE_CAP };
}

/* ---------------- 主入口：按城市逐区扫描 ---------------- */
/**
 * @param {object} o
 * @param {string} o.keyword   行业关键词，如「跨境电商」「注塑加工」
 * @param {string} o.city      城市名，如「深圳」
 * @param {boolean} o.companyOnly 是否只要「公司企业」类目（types=170000）
 * @param {boolean} o.byDistrict  是否逐区扫描（可突破 225 条上限，但调用次数翻倍）
 * @param {number}  o.limit    最多返回多少条
 */
export async function discover({
  keyword, city, companyOnly = true, byDistrict = true, limit = 500,
  onLog, onCall, shouldStop,
} = {}) {
  keyword = String(keyword ?? '').trim();
  if (!keyword) throw new AmapError('请填写行业关键词', 'BAD_ARG');
  if (keyword.length > 40) throw new AmapError('关键词太长了，请精简到 40 个字以内', 'BAD_ARG');
  if (!String(city ?? '').trim()) throw new AmapError('请填写城市', 'BAD_ARG');

  const types = companyOnly ? '170000' : '';
  const seen = new Set();
  const all = [];
  let truncatedAreas = 0;
  let quotaHit = '';

  const push = list => {
    for (const p of list) {
      const k = p.id || p.name + p.rawAddress;
      if (!p.name || seen.has(k)) continue;
      seen.add(k);
      all.push(p);
    }
  };

  const info = await getDistricts(city);
  onCall?.();
  onLog?.(`${info.name} 共 ${info.districts.length} 个区县`);

  if (!byDistrict || !info.districts.length) {
    onLog?.(info.districts.length ? `全市扫描「${keyword}」…` : `${info.name} 没有下辖区县，整体扫描「${keyword}」…`);
    const r = await scanArea({ keyword, adcode: info.adcode, types, onCall });
    push(r.list);
    if (r.truncated) truncatedAreas++;
    if (r.quota) quotaHit = r.quota;
  } else {
    for (const d of info.districts) {
      if (shouldStop?.()) { onLog?.('已取消，停止扫描'); break; }
      if (all.length >= limit) { onLog?.(`已达上限 ${limit} 条，停止扫描`); break; }
      try {
        const r = await scanArea({ keyword, adcode: d.adcode, types, onCall, districtName: d.name });
        push(r.list);
        if (r.truncated) truncatedAreas++;
        onLog?.(`${d.name}：${r.list.length} 条（累计去重后 ${all.length}）`);
        if (r.quota) { quotaHit = r.quota; break; }
      } catch (e) {
        onLog?.(`${d.name} 扫描失败：${e.message}`);
        if (e.code === 'AUTH') throw e;
        if (e.code === 'QUOTA') {
          // 已经扫到一部分时，把已得结果交给用户，别整个丢掉
          if (all.length) { quotaHit = e.message; break; }
          throw e;
        }
      }
      await sleep(220);
    }
  }

  const companies = all.filter(looksLikeCompany).slice(0, limit);
  const withPhone = companies.filter(c => c.phones.length).length;

  return {
    city: info.name,
    keyword,
    total: all.length,
    companies,
    stats: {
      kept: companies.length,
      dropped: all.length - companies.length,
      withPhone,
      phoneRate: companies.length ? Math.round((withPhone / companies.length) * 100) : 0,
      fullName: companies.filter(c => c.isFullName).length,
      truncated: truncatedAreas,      // 有几个区域的结果超过 225 条上限、可能没取全
      quotaHit,                       // 非空表示中途配额用完，结果只是一部分
    },
  };
}
