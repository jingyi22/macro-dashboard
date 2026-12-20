// 统一 HTTP 层：超时 + 重试 + 编码处理。全部用 Node 内置 fetch，无第三方依赖。
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function decode(buf, encoding) {
  if (!encoding) return buf.toString('utf8');
  try {
    return new TextDecoder(encoding).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

export async function fetchText(url, { headers = {}, timeout = 25000, retries = 2, encoding } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: ac.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return decode(Buffer.from(await res.arrayBuffer()), encoding);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(700 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${url} -> ${lastErr?.message || lastErr}`);
}

export async function fetchJson(url, opts) {
  const text = await fetchText(url, opts);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`非 JSON 响应: ${text.slice(0, 80).replace(/\s+/g, ' ')}`);
  }
}

export async function postJson(url, body, { headers = {}, timeout = 25000, retries = 2 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'User-Agent': UA, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return JSON.parse(await res.text());
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(700 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${url} -> ${lastErr?.message || lastErr}`);
}
