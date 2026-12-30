// Cloudflare Worker proxy for the Swift RMM hub: a custom domain in front of the
// hub that is already published through Tailscale Funnel. Needs no connector on the
// PC, so it works when cloudflared cannot reach Cloudflare (outbound 7844 blocked).

import { cleanOrigin } from './join.js';

export const WORKER_ORIGIN = 'https://desktop-hanbclp.tail6ce0ef.ts.net';

// Full worker source, ready to paste into the Cloudflare dashboard ("Edit code").
export function workerSource(origin = WORKER_ORIGIN) {
  const hub = cleanOrigin(origin);
  return [
    '// Swift RMM — Cloudflare Worker proxy. Paste into the Worker editor and Deploy;',
    '// then add a Route: <your domain>/* to this Worker.',
    'const ORIGIN = ' + JSON.stringify(hub) + ';',
    '',
    'export default {',
    '  async fetch(request) {',
    '    const here = new URL(request.url);',
    '    const target = new URL(here.pathname + here.search, ORIGIN);',
    '    const headers = new Headers(request.headers);',
    '    headers.delete("host");',
    '    headers.set("x-forwarded-host", here.host);',
    '    const init = { method: request.method, headers, redirect: "manual" };',
    '    if (request.method !== "GET" && request.method !== "HEAD" && request.body) init.body = request.body;',
    '    let upstream;',
    '    try {',
    '      upstream = await fetch(target.toString(), init);',
    '    } catch (err) {',
    '      const msg = err && err.message ? err.message : String(err);',
    '      return new Response("Swift RMM origin unreachable (" + msg + "). Is the hub running at " + ORIGIN + "?",',
    '        { status: 502, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });',
    '    }',
    '    if (upstream.webSocket) return new Response(null, { status: 101, webSocket: upstream.webSocket });',
    '    return upstream;',
    '  },',
    '};',
    '',
  ].join('\n');
}
