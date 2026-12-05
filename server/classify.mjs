// 商务合作价值识别 + 线索评分
// 这是本工具的核心：从一堆联系方式里挑出「真正能谈合作的」，并告诉你先打哪个电话、先发哪个邮箱。

/* ------------------------------------------------------------------ *
 *  邮箱：按 @ 前面的部分识别用途
 * ------------------------------------------------------------------ */

// 把 @ 前面的部分按「非字母」切成词（xiaomi-bd → xiaomi、bd）。
// 短词（bd / hr / pr / ip / law …）必须整词匹配，否则 philip@ 会被当成法务、chris@ 当成 HR、abdul@ 当成商务拓展。
const words = local => String(local).toLowerCase().split(/[^a-z]+/).filter(Boolean);
const anyWord = (ws, list) => ws.some(w => list.includes(w));
const startsWith = (ws, list) => ws.some(w => list.some(p => w.startsWith(p)));
const contains = (local, re) => re.test(local);

// 正向：命中即为商务线索，分数越高越值得先联系
const MAIL_RULES = [
  { score: 100, tag: '商务拓展', test: (l, ws) => anyWord(ws, ['bd', 'bizdev', 'develop'])
      || startsWith(ws, ['biz', 'business']) || ws.some(w => w.length >= 3 && w.endsWith('bd')) },   // gamebd、iot-bd
  { score: 95,  tag: '合作洽谈', test: (l, ws) => anyWord(ws, ['coop', 'cooperation', 'partner', 'partners', 'partnership', 'alliance', 'hezuo', 'hz']) },
  { score: 90,  tag: '开放合作', test: (l, ws) => anyWord(ws, ['developer', 'developers', 'kaifang', 'openapi', 'openplatform'])
      || (ws.includes('open') && ws.includes('platform')) },
  { score: 88,  tag: '招商加盟', test: (l, ws) => contains(l, /(zhaoshang|franchise|jiameng|daili)/i)
      || anyWord(ws, ['invest', 'investment', 'join', 'agent', 'agents']) },
  { score: 85,  tag: '销售商机', test: (l, ws) => startsWith(ws, ['sales', 'market', 'shichang', 'xiaoshou']) || anyWord(ws, ['sale']) },
  { score: 70,  tag: '采购供应', test: (l, ws) => contains(l, /(caigou|gongying)/i)
      || anyWord(ws, ['purchase', 'purchasing', 'buyer', 'buy', 'procure', 'procurement', 'supply', 'supplier', 'vendor']) },
  { score: 60,  tag: '商务对接', test: (l, ws) => anyWord(ws, ['contact', 'info', 'service', 'services', 'kefu', 'support', 'hello', 'inquiry', 'enquiry']) },
  { score: 58,  tag: '企业总邮箱', test: l => /^(company|corp|office|admin|mail|master|qiye|gongsi)$/i.test(l) },
  { score: 55,  tag: '品牌市场', test: (l, ws) => anyWord(ws, ['pr', 'media', 'brand', 'pinpai', 'press']) },
  { score: 45,  tag: '招聘HR',  test: (l, ws) => contains(l, /zhaopin/i)
      || anyWord(ws, ['hr', 'job', 'jobs', 'recruit', 'recruiting', 'recruitment', 'talent', 'career', 'careers']) },
  { score: 40,  tag: '售后服务', test: (l, ws) => contains(l, /(shouhou|weixiu|fuwu)/i) || anyWord(ws, ['repair', 'aftersale', 'aftersales']) },
];

// 负向：这些邮箱发过去不但没用，还可能惹麻烦
const MAIL_BLOCK = [
  { tag: '投诉举报', test: (l, ws) => contains(l, /(tousu|complain|jubao)/i) || anyWord(ws, ['report', 'abuse', 'fraud', 'risk', 'security']) },
  { tag: '法务合规', test: (l, ws) => contains(l, /(legal|compliance|copyright|infringe|falv)/i) || anyWord(ws, ['law', 'ip', 'dmca']) },
  { tag: '未成年/隐私', test: (l, ws) => contains(l, /(privacy|gdpr)/i) || anyWord(ws, ['minor', 'child', 'children', 'kids']) },
  { tag: '财务开票', test: (l, ws) => contains(l, /(finance|invoice|fapiao|caiwu)/i) || anyWord(ws, ['tax', 'account', 'accounts', 'accounting']) },
];

export function classifyEmail(mail) {
  const local = String(mail).split('@')[0] ?? '';
  const ws = words(local);
  // 售后邮箱（after-sale）里带 sale，要先于「销售」判断
  if (/after[-_.]?sales?/i.test(local)) return { score: 40, tag: '售后服务', negative: false };
  for (const b of MAIL_BLOCK) if (b.test(local, ws)) return { score: 5, tag: b.tag, negative: true };
  for (const r of MAIL_RULES) if (r.test(local, ws)) return { score: r.score, tag: r.tag, negative: false };
  // 形如 zhangsan@ 的个人邮箱：有真人，但意图未知
  if (/^[a-z]{4,20}$/i.test(local)) return { score: 50, tag: '个人邮箱', negative: false };
  return { score: 35, tag: '其他', negative: false };
}

/* ------------------------------------------------------------------ *
 *  电话：按号码类型分级（手机能直接找到人，排最前）
 * ------------------------------------------------------------------ */
export function classifyPhone(number) {
  const num = String(number ?? '');
  if (/^400|^800/.test(num)) return { number: num, score: 70, tag: '全国服务热线' };
  if (/^1[3-9]\d{9}$/.test(num)) return { number: num, score: 82, tag: '手机直线' };
  if (/^0\d{2,3}-?\d{7,8}$/.test(num)) return { number: num, score: 66, tag: '固话' };
  return { number: num, score: 40, tag: '其他号码' };
}

/* ------------------------------------------------------------------ *
 *  线索综合评分：这家公司好不好联系
 * ------------------------------------------------------------------ */
export function scoreLead({ contacts = {} } = {}) {
  const bestPhone = contacts.phones?.[0]?.score ?? 0;
  const bestMail = contacts.emails?.find(e => !e.negative)?.score ?? 0;

  // 可触达性（0-60）：能不能找到人
  const reach = Math.round(bestPhone * 0.35 + bestMail * 0.25);

  // 联系方式丰富度（0-15）
  const rich = Math.round(Math.min(15,
    (contacts.phones?.length ?? 0) * 2 +
    (contacts.emails?.filter(e => !e.negative).length ?? 0) * 1.5 +
    (contacts.sites?.some(s => s.official) ? 4 : 0)));

  // 两项满分 75，换算成百分制
  const total = Math.round(Math.max(0, Math.min(100, ((reach + rich) / 75) * 100)));
  const stars = total >= 80 ? 5 : total >= 65 ? 4 : total >= 48 ? 3 : total >= 30 ? 2 : 1;
  return { total, stars, reach, rich };
}

/* ------------------------------------------------------------------ *
 *  推荐的最佳触达方式（直接告诉用户「打哪个电话、发哪个邮箱」）
 * ------------------------------------------------------------------ */
export function bestChannel(contacts) {
  const p = contacts.phones?.[0];
  const e = contacts.emails?.find(x => !x.negative);
  const site = contacts.sites?.find(s => s.official);
  const parts = [];
  if (p) parts.push({ type: 'phone', value: p.number, label: p.tag });
  if (e) parts.push({ type: 'email', value: e.address, label: e.tag });
  if (site) parts.push({ type: 'site', value: site.url, label: '官网' });
  return parts;
}
