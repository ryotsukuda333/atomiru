// GET /api/analytics-region: 日本からのアクセスかどうかだけを返す（アクセス解析の初期設定の判定用）。
// 同じ階層の [[path]].js より具体的なルートなので、このパスだけはWorkerへ渡さずここで応答する。
// 国はCloudflareが付けるrequest.cfだけを見る。ヘッダーやクエリは偽装できるため使わない。
// 国・IPアドレスは応答にも記録にも残さず、外部へも通信しない。

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
};

/**
 * GET以外もここで断る（onRequestGetだけにすると、他のメソッドが [[path]].js へ流れるため）。
 * @param {{ request: Request & { cf?: { country?: unknown } } }} context
 * @returns {Response}
 */
export function onRequest(context) {
  const { request } = context;
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'method_not_allowed' }), { status: 405, headers: { ...HEADERS, allow: 'GET' } });
  }
  return new Response(JSON.stringify({ jp: request.cf?.country === 'JP' }), { status: 200, headers: HEADERS });
}
