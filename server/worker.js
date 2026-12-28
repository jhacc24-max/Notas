// Proxy de transcripción (Cloudflare Worker). Su único trabajo: guardar la clave de OpenAI/Groq en el
// servidor y reenviar el audio. No almacena ni registra audio ni texto.
//
// FALLA CERRADO: si falta cualquiera de las tres variables obligatorias, rechaza TODO pedido (500)
// en lugar de quedar abierto. Así nadie puede gastar tu clave por un olvido de configuración.
//
// Variables (wrangler secret put … / [vars] en wrangler.toml):
//   OPENAI_API_KEY  (obligatoria, secreto) clave de OpenAI, o la de Groq si usas UPSTREAM_URL
//   APP_TOKEN       (obligatoria, secreto, mínimo 24 caracteres) la app lo envía como "Bearer".
//                   Se escribe una sola vez en Ajustes → Opciones avanzadas; nunca va en el código.
//   ALLOWED_ORIGIN  (obligatoria) origen exacto de la app, ej. https://tuusuario.github.io
//                   (sin ruta ni barra final). Varios separados por coma. "*" NO se acepta.
//   MODEL           (opcional, por defecto "whisper-1"; también sirve "gpt-4o-mini-transcribe")
//   UPSTREAM_URL    (opcional) otro servicio compatible con OpenAI. GRATIS: Groq →
//                   https://api.groq.com/openai/v1/audio/transcriptions con MODEL=whisper-large-v3
//                   y OPENAI_API_KEY = tu clave gratuita de Groq (console.groq.com; tiene límites de uso)
//   RATE_LIMITER    (opcional, binding de Cloudflare) límite de pedidos por IP; ver wrangler.toml.
export const MAX_BYTES = 25 * 1024 * 1024; // límite de la API de OpenAI
export const MIN_TOKEN_LEN = 24;

const parseOrigins = (v) => String(v || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);

// El servidor está bien configurado solo si están las tres obligatorias y el origen no es comodín.
function configOk(env, origins) {
  return Boolean(env.OPENAI_API_KEY)
    && typeof env.APP_TOKEN === 'string' && env.APP_TOKEN.length >= MIN_TOKEN_LEN
    && origins.length > 0
    && origins.every((o) => /^https?:\/\/[^/\s*]+$/.test(o));
}

// Comparación en tiempo constante (sobre el hash, para no filtrar el largo del token).
async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const origins = parseOrigins(env.ALLOWED_ORIGIN);
    const origin = request.headers.get('Origin') || '';
    const originOk = origin !== '' && origins.includes(origin);
    // CORS solo para el origen permitido; a cualquier otro no se le da permiso.
    const cors = originOk ? {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Max-Age': '600',
      'Vary': 'Origin',
    } : { 'Vary': 'Origin' };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

    if (!configOk(env, origins)) return json({ error: 'server-misconfigured' }, 500);
    // Origen estricto: sin cabecera Origin o con otro origen, se rechaza (también el preflight).
    if (!originOk) return json({ error: 'origin' }, 403);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'method' }, 405);

    // La cabecera Origin la puede inventar quien no use navegador: el token es la defensa real.
    const auth = request.headers.get('Authorization') || '';
    if (!auth.startsWith('Bearer ') || !(await sameSecret(auth.slice(7), env.APP_TOKEN))) return json({ error: 'auth' }, 401);

    if (env.RATE_LIMITER) {
      const ip = request.headers.get('CF-Connecting-IP') || 'sin-ip';
      const { success } = await env.RATE_LIMITER.limit({ key: ip });
      if (!success) return json({ error: 'rate-limited' }, 429);
    }

    if (Number(request.headers.get('Content-Length') || 0) > MAX_BYTES) return json({ error: 'too-large' }, 413);

    let form;
    try { form = await request.formData(); } catch { return json({ error: 'bad-request' }, 400); }
    const file = form.get('file');
    if (!file || typeof file === 'string' || file.size > MAX_BYTES) return json({ error: 'file' }, 400);

    const out = new FormData();
    out.append('file', file, file.name || 'nota.webm');
    out.append('model', env.MODEL || 'whisper-1');
    out.append('language', String(form.get('language') || 'es').slice(0, 5));
    out.append('response_format', 'json');
    out.append('temperature', '0');
    // Contexto médico: Whisper usa el prompt como vocabulario/estilo esperado (≈224 tokens máx.).
    const prompt = String(form.get('prompt') || '').slice(0, 1200);
    if (prompt) out.append('prompt', prompt);

    const res = await fetch(env.UPSTREAM_URL || 'https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` }, body: out,
    });
    if (!res.ok) return json({ error: 'upstream', status: res.status }, 502);
    const data = await res.json();
    return json({ text: data.text ?? '' });
  },
};
