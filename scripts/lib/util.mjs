// 数据处理小工具：点序列统一为 [日期字符串, 数值]，按日期升序、日期唯一。

export function normalize(points) {
  const map = new Map();
  for (const [d, v] of points || []) {
    if (typeof d === 'string' && d && Number.isFinite(v)) map.set(d, v);
  }
  return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// 老数据打底、新数据覆盖：单个数据源失败时，历史不会被清空。
export function mergePoints(oldPoints, newPoints) {
  const map = new Map();
  for (const [d, v] of oldPoints || []) map.set(d, v);
  for (const [d, v] of newPoints || []) map.set(d, v);
  return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// 按日期对齐两条序列后逐点运算，只保留两边都有值的日期。
export function align(a, b, fn) {
  const mb = new Map((b || []).map(([d, v]) => [d, v]));
  const out = [];
  for (const [d, va] of a || []) {
    const vb = mb.get(d);
    if (vb == null) continue;
    const v = fn(va, vb);
    if (Number.isFinite(v)) out.push([d, v]);
  }
  return out;
}

export function round(v, digits = 4) {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

// 月度序列的同比（%）：需要 12 个月前的同一天（YYYY-MM-01）。
export function yoyByDate(points) {
  const map = new Map((points || []).map(([d, v]) => [d, v]));
  const out = [];
  for (const [d, v] of points || []) {
    const prev = map.get(`${Number(d.slice(0, 4)) - 1}${d.slice(4)}`);
    if (prev == null || prev === 0) continue;
    out.push([d, (v / prev - 1) * 100]);
  }
  return out;
}

// 相邻两期的差值（可带缩放，例如千人 -> 万人）。
export function diffPrev(points, scale = 1) {
  const out = [];
  for (let i = 1; i < (points || []).length; i++) {
    const v = (points[i][1] - points[i - 1][1]) * scale;
    if (Number.isFinite(v)) out.push([points[i][0], v]);
  }
  return out;
}

// 生成最近 n 个工作日（周一至周五）的日期字符串，从今天往前。
export function businessDaysBack(endDate, n) {
  const out = [];
  const d = new Date(`${endDate}T00:00:00Z`);
  while (out.length < n) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out.reverse();
}

export async function runPool(items, concurrency, worker) {
  let idx = 0;
  async function loop() {
    while (idx < items.length) {
      const item = items[idx++];
      await worker(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, loop));
}
