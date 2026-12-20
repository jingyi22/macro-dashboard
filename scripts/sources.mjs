// 各数据源适配器。每个函数只负责「拿到原始点序列」，失败直接抛错，
// 由 update-data.mjs 逐个指标隔离处理，一个源挂了不影响其他指标。
import { fetchText, fetchJson, postJson } from './lib/http.mjs';
import { normalize } from './lib/util.mjs';

// ---------- Yahoo Finance：日线历史 ----------
export async function yahooHistory(symbol, { range = '10y', interval = '1d' } = {}) {
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastErr;
  for (const host of hosts) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`;
        const j = await fetchJson(url, { headers: { Accept: 'application/json' }, timeout: 30000, retries: 0 });
        const r = j?.chart?.result?.[0];
        if (!r) throw new Error(j?.chart?.error?.description || '空结果');
        const ts = r.timestamp || [];
        const close = r.indicators?.quote?.[0]?.close || [];
        const offset = Number(r.meta?.gmtoffset || 0);
        const pts = [];
        for (let i = 0; i < ts.length; i++) {
          const v = close[i];
          if (v == null || !Number.isFinite(v)) continue;
          // 时间戳是交易所当地开盘时刻，加 gmtoffset 后取 UTC 日期 = 交易所当地日期
          pts.push([new Date((ts[i] + offset) * 1000).toISOString().slice(0, 10), v]);
        }
        if (!pts.length) throw new Error('无有效收盘价');
        return normalize(pts);
      } catch (err) {
        lastErr = err;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 600));
      }
    }
  }
  throw new Error(`Yahoo ${symbol} -> ${lastErr?.message || lastErr}`);
}

// ---------- 美国财政部：每日国债收益率曲线（名义 / TIPS 实际） ----------
function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

function toIsoDate(s) {
  const m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

export async function treasuryCurve(year, kind = 'nominal') {
  const type = kind === 'real' ? 'daily_treasury_real_yield_curve' : 'daily_treasury_yield_curve';
  const url =
    `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${year}/all` +
    `?type=${type}&field_tdr_date_value=${year}&page&_format=csv`;
  const text = await fetchText(url, { timeout: 30000 });
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) throw new Error(`财政部 ${year}/${kind} 无数据`);
  const head = splitCsvLine(lines[0]);
  const rows = [];
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const cells = splitCsvLine(line);
    const obj = {};
    head.forEach((h, i) => {
      obj[h] = cells[i];
    });
    const date = toIsoDate(obj.Date);
    if (date) rows.push({ ...obj, date });
  }
  if (!rows.length) throw new Error(`财政部 ${year}/${kind} 解析失败`);
  return rows;
}

// ---------- 纽约联储：SOFR ----------
export async function nyFedSofr(startDate, endDate) {
  const url = `https://markets.newyorkfed.org/api/rates/secured/sofr/search.json?startDate=${startDate}&endDate=${endDate}`;
  const j = await fetchJson(url, { timeout: 40000 });
  return normalize((j.refRates || []).map((r) => [r.effectiveDate, Number(r.percentRate)]));
}

// ---------- 美国劳工统计局：月度宏观序列 ----------
export async function blsSeries(seriesIds, startYear, endYear) {
  const j = await postJson(
    'https://api.bls.gov/publicAPI/v2/timeseries/data/',
    { seriesid: seriesIds, startyear: String(startYear), endyear: String(endYear) },
    { timeout: 40000 }
  );
  if (j.status !== 'REQUEST_SUCCEEDED') throw new Error(`BLS: ${(j.message || []).join('; ') || j.status}`);
  const out = {};
  for (const s of j.Results?.series || []) {
    out[s.seriesID] = normalize(
      (s.data || [])
        .filter((d) => /^M(0[1-9]|1[0-2])$/.test(d.period))
        .map((d) => [`${d.year}-${d.period.slice(1)}-01`, Number(d.value)])
    );
  }
  return out;
}

// ---------- 东方财富数据中心：中国月度宏观 ----------
export async function eastmoneyReport(reportName, pageSize = 300) {
  const url =
    `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=${reportName}` +
    `&columns=ALL&pageSize=${pageSize}&pageNumber=1&sortColumns=REPORT_DATE&sortTypes=-1`;
  const j = await fetchJson(url, { headers: { Referer: 'https://data.eastmoney.com/' }, timeout: 30000 });
  const rows = j?.result?.data;
  if (!Array.isArray(rows)) throw new Error(`东财 ${reportName}: ${j?.message || '无数据'}`);
  return rows;
}

export function pickField(rows, field) {
  return normalize(rows.map((r) => [String(r.REPORT_DATE).slice(0, 10), Number(r[field])]));
}

// ---------- 新浪财经：A股指数日线（最多 1023 根，约 4 年）----------
export async function sinaKline(symbol, datalen = 1023) {
  const url =
    `https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20k=/CN_MarketDataService.getKLineData` +
    `?symbol=${encodeURIComponent(symbol)}&scale=240&ma=no&datalen=${datalen}`;
  const text = await fetchText(url, { headers: { Referer: 'https://finance.sina.com.cn' }, timeout: 25000 });
  const start = text.indexOf('([');
  const end = text.lastIndexOf('])');
  if (start < 0 || end < 0) throw new Error(`新浪 K 线 ${symbol}: 返回格式异常`);
  let rows;
  try {
    rows = JSON.parse(text.slice(start + 1, end + 1));
  } catch {
    throw new Error(`新浪 K 线 ${symbol}: 解析失败`);
  }
  if (!Array.isArray(rows) || !rows.length) throw new Error(`新浪 K 线 ${symbol}: 无数据`);
  return normalize(rows.map((r) => [String(r.day).slice(0, 10), Number(r.close)]));
}

// ---------- 中债：关键期限收益率曲线（按日期抓 HTML 表格） ----------
const TENORS = ['3M', '6M', '1Y', '3Y', '5Y', '7Y', '10Y', '30Y'];

export function parseChinabond(html) {
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(html))) {
    const tr = m[1].replace(/<!--[\s\S]*?-->/g, '');
    const cells = [...tr.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) =>
      c[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim()
    );
    if (cells.length) rows.push(cells);
  }
  if (rows.length < 2) return null;
  const dateMatch = (rows[0][0] || '').match(/(\d{4}-\d{2}-\d{2})/);
  if (!dateMatch) return null;
  const out = { date: dateMatch[1], gov: null, credit: null };
  for (const cells of rows.slice(1)) {
    const label = cells[0] || '';
    const nums = cells.slice(1).map((c) => (c === '' ? null : Number(c)));
    const curve = {};
    TENORS.forEach((t, i) => {
      if (Number.isFinite(nums[i])) curve[t] = nums[i];
    });
    if (label.includes('国债收益率曲线')) out.gov = curve;
    else if (label.includes('中短期票据')) out.credit = curve;
  }
  return out.gov ? out : null;
}

export async function chinabondCurve(date) {
  const url =
    `https://yield.chinabond.com.cn/cbweb-cbrc-web/cbrc/queryGjqxInfo?workTime=${date}` +
    '&locale=zh_CN&zblx=txy&qxId=ycqx&yqqxN=N&yqqxK=K&wrjxCBFlag=0';
  const html = await fetchText(url, {
    headers: { Referer: 'https://yield.chinabond.com.cn/' },
    timeout: 20000,
    retries: 1,
  });
  return parseChinabond(html);
}

// ---------- 新浪行情：只作为 Yahoo 失败时的最新值兜底（无历史） ----------
export async function sinaLatest(codes) {
  const url = `https://hq.sinajs.cn/list=${codes.join(',')}`;
  const text = await fetchText(url, {
    headers: { Referer: 'https://finance.sina.com.cn' },
    encoding: 'gbk',
    timeout: 15000,
  });
  const out = {};
  for (const line of text.split('\n')) {
    const m = line.match(/var hq_str_([A-Za-z0-9_$]+)="([^"]*)"/);
    if (!m) continue;
    const code = m[1];
    const f = m[2].split(',');
    let price = NaN;
    let date = null;
    if (code.startsWith('hf_')) {
      price = Number(f[0]);
      date = f[12];
    } else if (code.startsWith('fx_')) {
      price = Number(f[8]);
      date = f[f.length - 1];
    } else if (code === 'DINIW') {
      price = Number(f[1]);
      date = f[f.length - 1];
    } else if (code.startsWith('gb_')) {
      price = Number(f[1]);
      date = String(f[3] || '').slice(0, 10);
    }
    if (Number.isFinite(price) && /^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) out[code] = [date, price];
  }
  return out;
}
