// 抓取 -> 合并 -> 派生 -> 写出 data/indicators.json 与 data/indicators.js
//
//   node scripts/update-data.mjs                 日常增量（GitHub Actions 每天跑这个）
//   node scripts/update-data.mjs --backfill      全量历史（首次初始化用）
//   node scripts/update-data.mjs --only=us10y,gold  只更新指定指标
//   node scripts/update-data.mjs --cn-days=750   中债按日回补的工作日数量
//
// 单个数据源失败不会清空历史：旧数据保留，该指标标记 stale 并记录 error。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GROUPS, SERIES, DERIVED } from './series.mjs';
import * as src from './sources.mjs';
import { mergePoints, normalize, round, businessDaysBack, runPool } from './lib/util.mjs';
import { sleep } from './lib/http.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const JSON_FILE = path.join(DATA_DIR, 'indicators.json');
const JS_FILE = path.join(DATA_DIR, 'indicators.js');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

const BACKFILL = flag('backfill');
const ONLY = opt('only') ? new Set(opt('only').split(',').map((s) => s.trim()).filter(Boolean)) : null;
const CN_DAYS = Number(opt('cn-days') || (BACKFILL ? 750 : 7));

const now = new Date();
const NOW_ISO = now.toISOString();
const TODAY = new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10); // 北京时间日期
const YEAR = Number(TODAY.slice(0, 4));

// 同一份原始响应只抓一次，多个指标共用。
const memo = new Map();
function once(key, fn) {
  if (!memo.has(key)) memo.set(key, fn());
  return memo.get(key);
}

async function readExisting() {
  try {
    return JSON.parse(await fs.readFile(JSON_FILE, 'utf8'));
  } catch {
    return { series: {} };
  }
}

function oldPoints(existing, id) {
  const s = existing.series?.[id];
  if (!s || !Array.isArray(s.d) || !Array.isArray(s.v)) return [];
  return s.d.map((d, i) => [d, s.v[i]]).filter(([, v]) => Number.isFinite(v));
}

// 中债只能按日期逐天抓取：预取一批日期，多个期限/曲线共用结果。
function chinabondAll() {
  return once('chinabond', async () => {
    const dates = businessDaysBack(TODAY, CN_DAYS);
    const out = new Map();
    let idx = 0;
    let done = 0;
    async function worker() {
      while (idx < dates.length) {
        const d = dates[idx++];
        try {
          const r = await src.chinabondCurve(d);
          if (r && r.date) out.set(r.date, r);
        } catch {
          // 节假日 / 当天未发布 / 被限流：跳过该日即可
        }
        done++;
        if (done % 100 === 0) console.log(`  中债回补 ${done}/${dates.length}（已得 ${out.size} 天）`);
        await sleep(150);
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
    return out;
  });
}

async function fetchBase(def) {
  const f = def.fetch;
  switch (f.type) {
    case 'yahoo': {
      const pts = await src.yahooHistory(f.symbol, { range: BACKFILL ? '10y' : '1y' });
      return f.transform === 'implied_rate' ? pts.map(([d, v]) => [d, 100 - v]) : pts;
    }
    case 'treasury': {
      const years = BACKFILL ? Array.from({ length: 10 }, (_, i) => YEAR - i) : [YEAR];
      const parts = await Promise.all(
        years.map((y) => once(`treasury:${f.kind}:${y}`, () => src.treasuryCurve(y, f.kind)))
      );
      return normalize(parts.flat().map((r) => [r.date, Number(r[f.tenor])]));
    }
    case 'sinaKline':
      return src.sinaKline(f.symbol);
    case 'sofr': {
      const start = BACKFILL ? `${YEAR - 10}-01-01` : `${YEAR - 1}-01-01`;
      return once(`sofr:${start}`, () => src.nyFedSofr(start, TODAY));
    }
    case 'bls': {
      const ids = SERIES.filter((s) => s.fetch?.type === 'bls').map((s) => s.fetch.seriesId);
      const all = await once('bls', () => src.blsSeries(ids, YEAR - 9, YEAR));
      return all[f.seriesId] || [];
    }
    case 'eastmoney': {
      const size = BACKFILL ? 500 : 36;
      const rows = await once(`em:${f.report}:${size}`, () => src.eastmoneyReport(f.report, size));
      return src.pickField(rows, f.field);
    }
    case 'chinabond': {
      const all = await chinabondAll();
      const pts = [];
      for (const [date, curve] of all) {
        const c = f.curve === 'credit' ? curve.credit : curve.gov;
        const v = c ? c[f.tenor] : null;
        if (Number.isFinite(v)) pts.push([date, v]);
      }
      return normalize(pts);
    }
    default:
      throw new Error(`未知数据源类型 ${f.type}`);
  }
}

async function loadOne(def) {
  try {
    return { ok: true, points: await fetchBase(def) };
  } catch (err) {
    if (def.sina) {
      try {
        const codes = SERIES.filter((s) => s.sina).map((s) => s.sina);
        const latest = await once('sina', () => src.sinaLatest(codes));
        const hit = latest[def.sina];
        if (hit) {
          const scale = def.sinaScale || 1;
          return { ok: true, points: [[hit[0], hit[1] * scale]], fallback: `主源失败，用新浪兜底：${err?.message || err}` };
        }
      } catch {
        // 兜底也失败，继续走失败分支
      }
    }
    return { ok: false, error: err?.message || String(err) };
  }
}

function pack(def, pts, { updatedAt, stale, error, note }) {
  const digits = Math.min(6, (def.decimals ?? 2) + 2);
  return {
    name: def.name,
    group: def.group,
    unit: def.unit ?? '',
    decimals: def.decimals ?? 2,
    freq: def.freq || 'D',
    source: def.source || '',
    desc: def.desc || '',
    hidden: !!def.hidden,
    updatedAt,
    lastDate: pts.length ? pts[pts.length - 1][0] : null,
    stale: !!stale,
    error: error || null,
    note: note || null,
    d: pts.map((p) => p[0]),
    v: pts.map((p) => round(p[1], digits)),
  };
}

async function main() {
  const existing = await readExisting();
  const base = {};
  for (const def of SERIES) base[def.id] = oldPoints(existing, def.id);

  const targets = SERIES.filter((d) => !ONLY || ONLY.has(d.id));
  const results = {};
  console.log(`开始更新：${BACKFILL ? '全量回补' : '日常增量'}，指标 ${targets.length} 个，中债回补 ${CN_DAYS} 个工作日`);

  await runPool(targets, 3, async (def) => {
    const r = await loadOne(def);
    results[def.id] = r;
    if (r.ok) base[def.id] = mergePoints(base[def.id], r.points);
  });

  const out = { generatedAt: NOW_ISO, generatedDate: TODAY, groups: GROUPS, order: [], series: {} };
  for (const def of SERIES) {
    const r = results[def.id];
    const old = existing.series?.[def.id];
    out.order.push(def.id);
    out.series[def.id] = pack(def, base[def.id], {
      updatedAt: r?.ok ? NOW_ISO : old?.updatedAt || null,
      stale: r && !r.ok && base[def.id].length > 0,
      error: r && !r.ok ? r.error : null,
      note: r?.fallback || null,
    });
  }

  const get = (id) => base[id] || [];
  for (const def of DERIVED) {
    let pts = [];
    let error = null;
    try {
      pts = normalize(def.fn(get) || []);
    } catch (err) {
      error = err?.message || String(err);
    }
    out.order.push(def.id);
    out.series[def.id] = pack(def, pts, { updatedAt: NOW_ISO, stale: false, error });
  }

  const text = JSON.stringify(out);
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(JSON_FILE, text);
  await fs.writeFile(JS_FILE, `// 由 scripts/update-data.mjs 自动生成，请勿手改\nwindow.MACRO_DATA = ${text};\n`);

  const rows = out.order
    .map((id) => out.series[id])
    .filter((s) => !s.hidden)
    .map((s) => ({
      指标: s.name,
      点数: s.d.length,
      起: s.d[0] || '-',
      止: s.lastDate || '-',
      状态: s.stale ? '沿用旧数据' : s.error ? '无数据' : s.note ? '兜底' : 'OK',
    }));
  console.table(rows);

  const bad = out.order.map((id) => out.series[id]).filter((s) => s.error || s.stale);
  console.log(`完成：${rows.length} 个展示指标，${(text.length / 1024 / 1024).toFixed(2)} MB`);
  if (bad.length) {
    console.log('以下指标本次未取到新数据（已保留历史）：');
    for (const s of bad) console.log(`  - ${s.name}: ${s.error}`);
  }
}

main().catch((err) => {
  console.error('更新失败：', err);
  process.exit(1);
});
