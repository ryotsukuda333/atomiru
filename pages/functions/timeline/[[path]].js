// /timeline と /timeline/{at} をSSRする（データは Service Binding の /api/timeline のみ）。
import { handleTimeline } from '../../lib/timeline.js';

export async function onRequest({ request, env }) {
  return handleTimeline({ request, env });
}
