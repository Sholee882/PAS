// 질문 하나를 앱과 같은 코드(src/ai.js의 pick)로 Workers AI에 보내고, 고른 타일과 채점 결과를 돌려준다.
// 장부(D1)는 연결하지 않는다. 보내는 것은 questions.js의 지어낸 이름과 질문뿐이다.

import { callOf } from '../../src/ai-tiles.js';
import { pick } from '../../src/ai.js';
import { book, isRight, QUESTIONS } from './questions.js';

// 뉴런 단가: 백만 토큰당 (developers.cloudflare.com/workers-ai/platform/pricing, 2026-12 확인). 앞 질문과 같은 앞부분은 반값
const PRICE = { input: 9091, cached: 4545.5, output: 27273 };
const neurons = (u) => { const c = u?.prompt_tokens_details?.cached_tokens ?? 0; return (((u?.prompt_tokens ?? 0) - c) * PRICE.input + c * PRICE.cached + (u?.completion_tokens ?? 0) * PRICE.output) / 1e6; };

const args = (o) => Object.entries(o).map(([k, v]) => `${k}: ${v}`).join(', ');
const words = (B, r) => [...r.tiles.map((t) => callOf(B, t)).map((c) => (c ? `${c.name}(${args(c.args)})` : '?')),
  ...r.entries.map((e) => `write_entry(${args({ ...e.set, ...(e.cats.length ? { 추천: e.cats.join('·') } : {}), ...(e.new ? { target: '새 거래' } : {}) })})`),
  ...(r.reply ? [`“${r.reply}”`] : [])].join(' + ');

const json = (v, status = 200) => Response.json(v, { status, headers: { 'cache-control': 'no-store' } });

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    if (req.method === 'GET' && pathname === '/questions') return json(QUESTIONS.map(([id, group, text, , x]) => ({ id, group, text, note: x?.draft ? '초안 있음' : x?.history ? `앞 질문: ${x.history[0].t}` : '' })));
    if (req.method !== 'POST' || pathname !== '/run') return json({ error: 'not found' }, 404);
    // 다른 사이트가 이 주소로 몰래 보내지 못하게 JSON 요청만 받는다
    if (!req.headers.get('content-type')?.startsWith('application/json')) return json({ error: 'json only' }, 415);
    const { id } = await req.json().catch(() => ({})), q = QUESTIONS.find((x) => x[0] === id);
    if (!q) return json({ error: 'bad request' }, 400);

    const B = book(), used = [], t0 = Date.now();
    const AI = { run: async (...a) => { const out = await env.AI.run(...a); used.push(out?.usage); return out; } };
    try {
      const r = await pick({ AI }, B, { text: q[2], ...q[4] });
      return json({ right: isRight(q[3], r), got: words(B, r), ms: Date.now() - t0, calls: used.length, neurons: used.reduce((s, u) => s + neurons(u), 0) });
    } catch (e) {
      return json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
    }
  },
};
