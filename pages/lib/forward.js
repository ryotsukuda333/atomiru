// Pages Functions 共通: 元Requestを加工せず Service Binding 経由で非公開Worker `atomiru` へ渡す。
// Pagesと同一オリジンのまま処理し、外部URLへは転送しない。
// functions/ の外に置く（functions/ 配下の .js はルートとして公開されるため）。

/**
 * @param {{ request: Request, env: { ATOMIRU?: { fetch(req: Request): Promise<Response> } } }} context
 * @returns {Promise<Response>}
 */
export function forwardToWorker(context) {
  const worker = context.env.ATOMIRU;
  if (!worker || typeof worker.fetch !== 'function') {
    return Promise.resolve(
      new Response(JSON.stringify({ error: 'service_unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      }),
    );
  }
  return worker.fetch(context.request);
}
