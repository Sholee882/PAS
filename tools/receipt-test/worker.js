// 증빙 사진 한 장을 Workers AI 모델 하나에 보내고 읽은 값을 돌려준다.
// 사진과 결과는 저장하거나 로그로 남기지 않는다.

import { answerText, jsonIn, normalizeRead, READ_PROMPT } from '../../src/ai.js';

// 뉴런 단가: 백만 토큰당 (developers.cloudflare.com/workers-ai/platform/pricing, 2026-12 확인)
export const MODELS = [
  { key: 'gemma', name: 'Gemma 4 26B', id: '@cf/google/gemma-4-26b-a4b-it', nIn: 9091, nOut: 27273,
    opts: { max_completion_tokens: 1000, chat_template_kwargs: { enable_thinking: false } } },
  { key: 'llama', name: 'Llama 4 Scout', id: '@cf/meta/llama-4-scout-17b-16e-instruct', nIn: 24545, nOut: 77273,
    opts: { max_tokens: 1000 } },
  { key: 'qwen', name: 'Qwen 3.8 27B', id: '@cf/qwen/qwen3.8-27b', nIn: 40909, nOut: 290909,
    opts: { max_completion_tokens: 1000, chat_template_kwargs: { enable_thinking: false } } },
];

// 앱과 같은 지시문·정리 규칙을 쓴다
const fields = (text, today) => {
  const r = normalizeRead(jsonIn(text), today);
  return r && { merchant: r.vendor || null, date: r.dates.length === 1 ? r.dates[0] : r.dates.join(' / ') || null, amount: r.amt || null, method: r.pay || null, flow: r.flow || null };
};

const json = (v, status = 200) => Response.json(v, { status, headers: { 'cache-control': 'no-store' } });

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    if (req.method === 'GET' && pathname === '/models') return json(MODELS.map(({ key, name }) => ({ key, name })));
    if (req.method !== 'POST' || pathname !== '/run') return json({ error: 'not found' }, 404);
    // 다른 사이트가 이 주소로 몰래 보내지 못하게 JSON 요청만 받는다
    if (!req.headers.get('content-type')?.startsWith('application/json')) return json({ error: 'json only' }, 415);

    const { model, image, today } = await req.json().catch(() => ({}));
    const m = MODELS.find(x => x.key === model);
    if (!m || !/^data:image\/jpeg;base64,/.test(image ?? '') || !/^\d{4}-\d\d-\d\d$/.test(today ?? '')) return json({ error: 'bad request' }, 400);

    const t0 = Date.now();
    try {
      const out = await env.AI.run(m.id, {
        messages: [{ role: 'user', content: [{ type: 'text', text: READ_PROMPT }, { type: 'image_url', image_url: { url: image } }] }],
        temperature: 0,
        ...m.opts,
      });
      const u = out?.usage;
      return json({
        fields: fields(answerText(out), today),
        ms: Date.now() - t0,
        neurons: u?.prompt_tokens == null ? null : (u.prompt_tokens * m.nIn + (u.completion_tokens ?? 0) * m.nOut) / 1e6,
      });
    } catch (e) {
      return json({ error: String(e?.message ?? e).slice(0, 300), ms: Date.now() - t0 }, 502);
    }
  },
};
