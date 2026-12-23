// 채점 규칙. 날짜·금액·구분은 정확히 같아야 하고, 거래처·지출수단은 표기 차이를 봐준다.
export const FIELDS = [['merchant', '거래처'], ['date', '날짜'], ['amount', '금액'], ['method', '지출수단'], ['flow', '구분']];

const norm = s => String(s).toLowerCase().normalize('NFC').replace(/\(주\)|㈜|주식회사/g, '').replace(/[^\p{L}\p{N}]/gu, '');

export function isRight(field, truth, got) {
  const t = truth ?? '', g = got ?? '';
  if (t === '' || g === '') return t === '' && g === '';   // 사진에 없는 값은 비워야 정답
  if (field === 'amount') return Number(t) === Number(g);
  if (field === 'date' || field === 'flow') return t === g;
  const a = norm(t), b = norm(g);
  if (!a || !b) return false;
  return a === b || (Math.min(a.length, b.length) >= 2 && (a.includes(b) || b.includes(a)));
}
