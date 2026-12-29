// Ventas Randers — conector MCP para Claude (Cloudflare Worker)
// Trae las ventas de Mercado Libre y de la tienda VTEX (Tienda Randers) para el Tablero de ventas.
//
// Rutas:
//   GET  /                       página de estado (no muestra datos de ventas)
//   GET  /auth/start?k=CLAVE     autoriza tu cuenta de vendedor de Mercado Libre
//   GET  /auth/callback          Mercado Libre vuelve acá con el código
//   GET  /auth/google/start?k=CLAVE   autoriza tu usuario de Google para leer Analytics
//   POST /mcp/CLAVE              endpoint MCP que agregás en Claude como conector
//
// Variables (wrangler.toml) y secretos (npx wrangler secret put …):
//   ML_CLIENT_ID      App ID de la aplicación de Mercado Libre
//   ML_CLIENT_SECRET  Secret Key de la aplicación de Mercado Libre   (secreto)
//   VTEX_ACCOUNT      nombre de la cuenta VTEX (lo que va antes de .myvtex.com)
//   VTEX_APP_KEY      App Key de la clave de API de VTEX             (secreto)
//   VTEX_APP_TOKEN    App Token de la clave de API de VTEX           (secreto)
//   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET   credencial OAuth para leer Analytics con tu usuario (el segundo, secreto)
//   GOOGLE_SA_KEY     archivo JSON de la cuenta de servicio de Google (secreto): Google Ads y Analytics
//   GOOGLE_ADS_CUSTOMER_ID / GOOGLE_ADS_LOGIN_ID   cuenta de Google Ads y, si hay, la cuenta administradora
//   GA4_PROPIEDADES   propiedades de Analytics por marca, ej. "Randers:123456,Bebesit:654321"
//   META_ACCESS_TOKEN token del usuario del sistema de Meta          (secreto)
//   META_AD_ACCOUNT_ID cuenta publicitaria de Meta (solo números)
//   MCP_KEY           clave larga al azar que va en la URL           (secreto)
//   KV                espacio KV donde se guardan los tokens de Mercado Libre
//
// Privacidad: de cada venta se devuelve solo producto, cantidades, importes, estado,
// tipo de envío y provincia / localidad / código postal de entrega. Nunca nombres,
// emails, teléfonos, documentos ni la calle.

const ML_API = 'https://api.mercadolibre.com';
const ML_AUTH = 'https://auth.mercadolibre.com.ar/authorization';
const PAGE = 40;   // órdenes por llamada: el plan gratuito permite 50 consultas salientes por llamada
const TZ = '-03:00';
const PUB_PAGE = 20; // publicaciones por llamada: 1 búsqueda + 20 detalles + costos, dentro del límite de 50 consultas

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/' && req.method === 'GET') return statusPage(env);
      if (url.pathname === '/auth/start') return authStart(url, env);
      if (url.pathname === '/auth/callback') return authCallback(url, env);
      if (url.pathname === '/auth/google/start') return googleStart(url, env);
      if (url.pathname === '/auth/google/callback') return googleCallback(url, env);
      if (url.pathname.startsWith('/mcp/')) {
        const key = url.pathname.slice(5);
        if (!env.MCP_KEY || !safeEqual(key, env.MCP_KEY)) return new Response('Not found', { status: 404 });
        if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
        return mcp(req, env);
      }
      return new Response('Not found', { status: 404 });
    } catch (e) {
      return new Response('Error: ' + (e && e.message || e), { status: 500 });
    }
  }
};

class ToolError extends Error {}

// =====================================================================
// Mercado Libre: autorización
// =====================================================================
function redirectUri(env, url) { return env.REDIRECT_URI || (url.origin + '/auth/callback'); }

async function authStart(url, env) {
  if (!safeEqual(url.searchParams.get('k') || '', env.MCP_KEY || '')) return html('Falta la clave', '<p>Abrí este enlace con <code>?k=TU_MCP_KEY</code> al final.</p>', 403);
  if (!env.ML_CLIENT_ID || /PEGAR/.test(env.ML_CLIENT_ID)) return html('Falta el App ID', '<p>Completá <code>ML_CLIENT_ID</code> en <code>wrangler.toml</code> y volvé a publicar.</p>', 400);
  const state = crypto.randomUUID();
  // PKCE: Mercado Libre lo exige si la aplicación lo tiene activado, y no molesta si no
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  await env.KV.put('oauth_state', JSON.stringify({ state, verifier }), { expirationTtl: 600 });
  const u = new URL(ML_AUTH);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', env.ML_CLIENT_ID);
  u.searchParams.set('redirect_uri', redirectUri(env, url));
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return Response.redirect(u.toString(), 302);
}

async function authCallback(url, env) {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  let saved = null; try { saved = JSON.parse(await env.KV.get('oauth_state') || 'null'); } catch (e) {}
  if (!code) {
    const err = url.searchParams.get('error_description') || url.searchParams.get('error') || '';
    return html('Autorización cancelada', `<p>Mercado Libre no devolvió el código${err ? ': <b>' + esc(err) + '</b>' : ''}. Volvé a intentar desde <code>/auth/start</code>.</p>`, 400);
  }
  if (!saved || saved.state !== state) return html('El enlace venció', '<p>Pasaron más de 10 minutos o el enlace no es el último. Volvé a abrir <code>/auth/start?k=…</code>.</p>', 400);
  await env.KV.delete('oauth_state');
  const tok = await mlToken(env, { grant_type: 'authorization_code', code, redirect_uri: redirectUri(env, url), code_verifier: saved.verifier });
  await saveTokens(env, tok);
  let nick = '';
  try { const me = await mlGet(env, '/users/me'); nick = me.nickname || ''; await env.KV.put('nickname', nick); } catch (e) {}
  return html('Cuenta conectada', `<p>Listo: la cuenta de Mercado Libre <b>${esc(nick || String(tok.user_id))}</b> quedó autorizada.</p><p>Ya podés cerrar esta pestaña.</p>`);
}

async function mlToken(env, params) {
  const body = new URLSearchParams({ client_id: env.ML_CLIENT_ID, client_secret: env.ML_CLIENT_SECRET, ...params });
  const r = await fetch(ML_API + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new ToolError('Mercado Libre rechazó el token: ' + (j.message || j.error || r.status) + '. Repetí la autorización (/auth/start).');
  return j;
}
// La autorización se guarda en KV, pero se recuerda en memoria: el plan gratuito de Cloudflare permite
// 100.000 lecturas de KV por día y cada llamada hace decenas de consultas a Mercado Libre.
let ML_TOK = null, ML_TOK_LEIDO = 0;
async function saveTokens(env, t) {
  const tok = { access_token: t.access_token, refresh_token: t.refresh_token, user_id: t.user_id, scope: String(t.scope || ''), expires_at: Date.now() + (t.expires_in || 21600) * 1000 - 300000 };
  await env.KV.put('tokens', JSON.stringify(tok));
  ML_TOK = tok; ML_TOK_LEIDO = Date.now();
}
async function leerTokens(env) {
  // se relee de KV cada 10 minutos como mucho (por si otra instancia renovó el token)
  if (ML_TOK && Date.now() - ML_TOK_LEIDO < 10 * 60 * 1000) return ML_TOK;
  let raw = null;
  try { raw = await env.KV.get('tokens'); }
  catch (e) { if (ML_TOK) return ML_TOK; throw new ToolError('Cloudflare no deja leer el espacio de guardado (se alcanzó el límite diario de lecturas del plan gratuito). Se renueva a las 21 h de Argentina.'); }
  if (!raw) throw new ToolError('La cuenta de Mercado Libre todavía no está autorizada. Abrí TU_URL/auth/start?k=… (paso 7 de la guía).');
  ML_TOK = JSON.parse(raw); ML_TOK_LEIDO = Date.now();
  return ML_TOK;
}
async function accessToken(env, force) {
  let t = await leerTokens(env);
  if (force || Date.now() >= t.expires_at) { await saveTokens(env, await mlToken(env, { grant_type: 'refresh_token', refresh_token: t.refresh_token })); t = ML_TOK; }
  return t;
}
async function mlGet(env, path, extra) {
  const go = (t) => fetch(ML_API + path, { headers: { authorization: 'Bearer ' + t.access_token, accept: 'application/json', ...(extra || {}) } });
  let r = await go(await accessToken(env));
  if (r.status === 401) r = await go(await accessToken(env, true)); // token revocado antes de tiempo: un reintento
  if (!r.ok) { const e = new ToolError(`Mercado Libre respondió ${r.status} en ${path.split('?')[0]}`); e.status = r.status; const j = await r.json().catch(() => ({})); e.detalle = [j.code || j.error, j.message].filter((x) => typeof x === 'string').join(': ').slice(0, 200); throw e; }
  if (r.status === 204) return {};
  return r.json();
}

// =====================================================================
// Mercado Libre: ventas
// =====================================================================
// mismos nombres que usa el reporte "Ventas AR" (el tablero los unifica igual)
const ML_ENVIO = {
  fulfillment: 'Mercado Envíos Full',
  cross_docking: 'Colecta de Mercado Envíos',
  xd_drop_off: 'Colecta de Mercado Envíos',
  drop_off: 'Colecta de Mercado Envíos',
  self_service: 'Mercado Envíos Flex'
};
function mlEnvio(s) {
  if (!s) return 'Acuerdo con el comprador';
  const type = (s.logistic && s.logistic.type) || s.logistic_type || '';
  const mode = (s.logistic && s.logistic.mode) || s.mode || '';
  if (ML_ENVIO[type]) return ML_ENVIO[type];
  if (mode === 'me1') return 'Envío a tu cuenta';
  if (mode === 'custom' || mode === 'not_specified' || type === 'not_specified' || type === 'default') return 'Acuerdo con el comprador';
  return 'Mercado Envíos';
}
function mlGeo(s) {
  const a = s && ((s.destination && s.destination.shipping_address) || s.receiver_address);
  if (!a) return { provincia: '', localidad: '', cp: '' };
  const name = (x) => (x && typeof x === 'object' ? x.name : x) || '';
  return { provincia: name(a.state), localidad: name(a.city), cp: String(a.zip_code || '') };
}
// estado con las mismas palabras clave del reporte, para que el tablero detecte cancelaciones y devoluciones
function mlEstado(o, s) {
  const pagos = o.payments || [];
  const reembolsada = pagos.length && pagos.every((p) => p.status === 'refunded' || p.status === 'charged_back');
  const st = s && s.status, sub = (s && s.substatus) || '';
  const hist = (s && s.status_history) || {};
  const entregada = st === 'delivered' || !!hist.date_delivered || /returned|return/.test(sub);
  // una venta que llegó al comprador y después se canceló o reembolsó es una devolución, no una cancelación
  if ((o.status === 'cancelled' || o.status === 'invalid' || reembolsada) && entregada) return 'Devolución con reembolso al comprador';
  if (o.status === 'cancelled' || o.status === 'invalid') return 'Cancelada';
  if (reembolsada) return 'Devolución con reembolso al comprador';
  if (st === 'not_delivered' || /returned|return/.test(sub)) return 'No entregado (devuelto al vendedor)';
  if (o.status === 'partially_refunded') return 'Reembolso parcial';
  if (st === 'delivered') return 'Entregado';
  if (st === 'shipped') return 'En camino';
  if (o.status === 'payment_required' || o.status === 'payment_in_process') return 'Pago pendiente';
  return 'Venta concretada';
}

async function ventasML(env, args) {
  const desde = args && args.desde, hasta = (args && args.hasta) || desde;
  const offset = Math.max(0, parseInt((args && args.offset) || 0, 10) || 0);
  checkFechas(desde, hasta);
  const t = await accessToken(env);
  const q = new URLSearchParams({
    seller: String(t.user_id), sort: 'date_asc', limit: String(PAGE), offset: String(offset),
    'order.date_created.from': `${desde}T00:00:00.000${TZ}`, 'order.date_created.to': `${hasta}T23:59:59.999${TZ}`
  });
  const res = await mlGet(env, '/orders/search?' + q.toString());
  const orders = res.results || [];
  const shipIds = [...new Set(orders.map((o) => o.shipping && o.shipping.id).filter(Boolean))];
  const ships = new Map();
  await pool(shipIds, 8, async (id) => { try { ships.set(id, await mlGet(env, '/shipments/' + id, { 'x-format-new': 'true' })); } catch (e) { ships.set(id, null); } });
  const lineas = [];
  for (const o of orders) {
    const sid = o.shipping && o.shipping.id; const s = sid ? ships.get(sid) : null;
    const envio = sid ? (s ? mlEnvio(s) : 'Sin dato de envío') : 'Acuerdo con el comprador';
    const geo = mlGeo(s); const estado = mlEstado(o, s);
    for (const it of o.order_items || []) {
      const item = it.item || {};
      lineas.push({
        venta: String(o.id), paquete: o.pack_id ? String(o.pack_id) : null, fecha: o.date_created, estado,
        sku: item.seller_sku || item.seller_custom_field || 'sin SKU', mla: String(item.id || '').toUpperCase(), titulo: item.title || '',
        unidades: it.quantity || 1, ingresos: round2((it.unit_price || 0) * (it.quantity || 1)), envio, ...geo
      });
    }
  }
  const total = (res.paging && res.paging.total) || 0;
  const next = offset + orders.length;
  return { canal: 'Mercado Libre', desde, hasta, offset, total, siguiente_offset: orders.length && next < total ? next : null, ordenes: orders.length, lineas };
}

// =====================================================================
// Mercado Libre: publicaciones, SKUs y costo de financiación (cuotas)
// =====================================================================
const CAMP_RE = /(\d+x_campaign|pcj|cuota|ahora-|installment|co-funded)/i;
function itemSkus(it) {
  const out = new Set();
  const attrSku = (attrs) => { const a = (attrs || []).find((x) => x && x.id === 'SELLER_SKU'); return a && (a.value_name || (a.values && a.values[0] && a.values[0].name)); };
  // el SKU del vendedor es el atributo SELLER_SKU; seller_custom_field solo cuando no está
  const a = attrSku(it.attributes); if (a) out.add(String(a).trim());
  for (const v of it.variations || []) {
    const b = attrSku(v.attributes);
    if (b) out.add(String(b).trim()); else if (v.seller_custom_field) out.add(String(v.seller_custom_field).trim());
  }
  if (!out.size && it.seller_custom_field) out.add(String(it.seller_custom_field).trim());
  out.delete(''); return [...out];
}
function cuotasCampana(camp) { for (const c of camp || []) { const m = /^(\d+)x_campaign$/i.exec(c); if (m) return Number(m[1]); } return null; }
function itemCampanas(it) {
  const t = (it.tags || []).filter((x) => CAMP_RE.test(x));
  const st = (it.sale_terms || []).find((x) => x && x.id === 'INSTALLMENTS_CAMPAIGN');
  if (st && st.value_name && !t.includes(st.value_name)) t.push(st.value_name);
  return t.sort();
}
// El % de financiación viene en los datos de la publicación / SKU. Se busca en atributos, sale_terms y campos
// cuyo nombre hable de financiación (financing, cost_of_financing, installments…), en la publicación y en cada variación.
const FIN_KEY = /financing_cost|cost_of_financing|financing_add_on|costo_de_financiaci/i;
function numPct(v) {
  if (v == null) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  const m = String(v).replace(',', '.').match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
}
function finDe(obj, ruta, hallados, prof) {
  if (!obj || typeof obj !== 'object' || prof > 4) return;
  if (Array.isArray(obj)) {
    obj.forEach((x, i) => {
      // atributos / sale_terms: {id, name, value_name, value_struct}
      if (x && typeof x === 'object' && (x.id || x.name) && (FIN_KEY.test(String(x.id || '')) || FIN_KEY.test(String(x.name || '')))) {
        const v = numPct(x.value_struct && x.value_struct.number != null ? x.value_struct.number : x.value_name);
        if (v != null) hallados.push({ ruta: `${ruta}[${x.id || x.name}]`, valor: v });
      } else finDe(x, `${ruta}[${i}]`, hallados, prof + 1);
    });
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'variations' || k === 'pictures' || k === 'descriptions') continue;
    if (FIN_KEY.test(k) && (typeof v === 'number' || typeof v === 'string')) { const n = numPct(v); if (n != null) hallados.push({ ruta: `${ruta}.${k}`, valor: n }); }
    else if (v && typeof v === 'object') finDe(v, `${ruta}.${k}`, hallados, prof + 1);
  }
}
function finPublicacion(it) {
  const h = []; finDe(it, 'item', h, 0);
  const porSku = {};
  for (const v of it.variations || []) {
    const hv = []; finDe(v, 'variacion', hv, 0);
    const sku = (v.seller_custom_field || ((v.attributes || []).find((a) => a && a.id === 'SELLER_SKU') || {}).value_name || '').trim();
    if (sku && hv.length) porSku[sku] = hv[0].valor;
  }
  return { item: h.length ? h[0].valor : null, ruta: h.length ? h[0].ruta : null, porSku };
}

const LP_MEMO = new Map();
async function costoFinanciacion(env, it, camp) {
  const key = `lp:${it.listing_type_id}|${it.category_id}|${camp.join(',')}`;
  if (LP_MEMO.has(key)) return LP_MEMO.get(key);
  let hit = null; try { hit = await env.KV.get(key); } catch (e) {}
  if (hit) { const v = JSON.parse(hit); LP_MEMO.set(key, v); return v; }
  const q = new URLSearchParams({ price: String(it.price || 1000), listing_type_id: it.listing_type_id || '', category_id: it.category_id || '', currency_id: 'ARS' });
  if (camp.length) q.set('tags', camp.join(','));
  const r = await mlGet(env, '/sites/MLA/listing_prices?' + q.toString());
  const arr = Array.isArray(r) ? r : [r];
  const x = arr.find((e) => e && e.listing_type_id === it.listing_type_id) || arr[0] || {};
  const d = x.sale_fee_details || {};
  const out = { financiacion: typeof d.financing_add_on_fee === 'number' ? d.financing_add_on_fee : null, cargo_pct: typeof d.percentage_fee === 'number' ? d.percentage_fee : null };
  LP_MEMO.set(key, out);
  try { await env.KV.put(key, JSON.stringify(out), { expirationTtl: 21600 }); } catch (e) {}
  return out;
}
async function publicacionesML(env, args) {
  const estado = (args && args.estado) === 'paused' ? 'paused' : 'active';
  const t = await accessToken(env);
  const q = new URLSearchParams({ search_type: 'scan', status: estado, limit: String(PUB_PAGE) });
  if (args && args.scroll) q.set('scroll_id', String(args.scroll));
  const res = await mlGet(env, `/users/${t.user_id}/items/search?` + q.toString());
  const ids = res.results || [];
  // Mercado Libre ya no acepta el pedido múltiple (/items?ids=…): se piden de a una
  const items = []; let fallidas = 0;
  await pool(ids, 6, async (id) => { try { items.push(await mlGet(env, `/items/${id}?include_attributes=all`)); } catch (e) { fallidas++; } });
  if (ids.length && !items.length) throw new ToolError('Mercado Libre no devolvió el detalle de las publicaciones.');
  const memo = new Map(); let sinCosto = 0;
  await pool(items, 4, async (it) => {
    const camp = itemCampanas(it); it._camp = camp;
    it._fin = finPublicacion(it);
    const vars = Object.values(it._fin.porSku);
    if (it._fin.item != null || vars.length) return; // el dato vino en la publicación o en sus SKU
    const k = `${it.listing_type_id}|${it.category_id}|${camp.join(',')}`;
    if (!memo.has(k)) memo.set(k, costoFinanciacion(env, it, camp).catch(() => null));
    it._costo = await memo.get(k); if (!it._costo) sinCosto++;
  });
  const publicaciones = items.map((it) => {
    const f = it._fin; const vars = Object.values(f.porSku);
    const fin = f.item != null ? f.item : vars.length ? vars[0] : it._costo ? it._costo.financiacion : null;
    return {
      mla: String(it.id).toUpperCase(), titulo: it.title || '', estado: it.status || estado, tipo: it.listing_type_id || '', precio: it.price ?? null,
      skus: itemSkus(it), campanas: it._camp, cuotas_campana: cuotasCampana(it._camp), financiacion: fin, financiacion_por_sku: f.porSku,
      fuente: f.item != null ? f.ruta : vars.length ? 'variaciones (SKU)' : it._costo ? 'listing_prices' : null,
      cargo_pct: it._costo ? it._costo.cargo_pct : null
    };
  });
  return { estado, total: (res.paging && res.paging.total) || null, scroll: ids.length ? (res.scroll_id || null) : null, sin_costo: sinCosto, sin_detalle: fallidas, publicaciones };
}
async function diagnosticoML(env, args) {
  const mla = String((args && args.mla) || '').toUpperCase();
  if (!/^MLA\d+$/.test(mla)) throw new ToolError('Pasá un MLA, por ejemplo MLA1234567890.');
  const it = await mlGet(env, `/items/${mla}?include_attributes=all`);
  const camp = itemCampanas(it);
  const lp = async (tags) => { const q = new URLSearchParams({ price: String(it.price || 1000), listing_type_id: it.listing_type_id || '', category_id: it.category_id || '', currency_id: 'ARS' }); if (tags.length) q.set('tags', tags.join(',')); try { const r = await mlGet(env, '/sites/MLA/listing_prices?' + q.toString()); const arr = Array.isArray(r) ? r : [r]; const x = arr.find((e) => e && e.listing_type_id === it.listing_type_id) || arr[0] || {}; return x.sale_fee_details || null; } catch (e) { return { error: e.message }; } };
  const f = finPublicacion(it);
  return {
    mla, tipo: it.listing_type_id, categoria: it.category_id, precio: it.price, user_product_id: it.user_product_id || null,
    financiacion_encontrada: f, campanas: camp, skus: itemSkus(it), tags: it.tags || [],
    sale_terms: (it.sale_terms || []).map((x) => ({ id: x.id, nombre: x.name, valor: x.value_name })),
    atributos: (it.attributes || []).map((x) => ({ id: x.id, valor: x.value_name })),
    atributos_variaciones: (it.variations || []).slice(0, 5).map((v) => (v.attributes || []).map((x) => ({ id: x.id, valor: x.value_name }))),
    campos_del_item: Object.keys(it),
    costo_con_campana: await lp(camp), costo_sin_tags: await lp([])
  };
}

// =====================================================================
// VTEX (Tienda Randers)
// =====================================================================
function vtexBase(env) {
  if (!env.VTEX_ACCOUNT || /PEGAR/.test(env.VTEX_ACCOUNT)) throw new ToolError('Falta VTEX_ACCOUNT en wrangler.toml (paso 3 de la guía).');
  if (!env.VTEX_APP_KEY || !env.VTEX_APP_TOKEN) throw new ToolError('Faltan los secretos VTEX_APP_KEY y VTEX_APP_TOKEN (paso 4 de la guía).');
  return `https://${env.VTEX_ACCOUNT}.vtexcommercestable.com.br`;
}
async function vtexGet(env, path) {
  const r = await fetch(vtexBase(env) + path, { headers: { 'X-VTEX-API-AppKey': env.VTEX_APP_KEY, 'X-VTEX-API-AppToken': env.VTEX_APP_TOKEN, accept: 'application/json' } });
  if (r.status === 401 || r.status === 403) throw new ToolError(`VTEX respondió ${r.status}: la clave de API no tiene permiso. Revisá que su rol tenga "View order" y "List orders" (paso 1 de la guía).`);
  if (r.status === 429) throw new ToolError('VTEX pidió esperar (demasiadas consultas). Probá de nuevo en un minuto.');
  if (!r.ok) throw new ToolError(`VTEX respondió ${r.status} en ${path.split('?')[0]}`);
  return r.json();
}
const VTEX_CANC = new Set(['canceled', 'cancel', 'cancellation-requested', 'request-cancel', 'canceling']);
const VTEX_PEND = new Set(['order-created', 'order-completed', 'on-order-completed', 'payment-pending', 'approve-payment', 'waiting-for-authorization', 'waiting-ffmt-authorization', 'waiting-for-manual-authorization', 'authorize-fulfillment', 'waiting-for-sellers-confirmation']);
function vtexEstado(o) {
  const pk = (o.packageAttachment && o.packageAttachment.packages) || [];
  if (pk.some((p) => p && String(p.type || '').toLowerCase() === 'input')) return 'Devolución';
  // cancelado después de facturado: se devolvió
  if (VTEX_CANC.has(o.status) && pk.some((p) => p && String(p.type || 'output').toLowerCase() === 'output' && p.invoiceNumber)) return 'Devolución';
  if (VTEX_CANC.has(o.status)) return 'Cancelada';
  if (VTEX_PEND.has(o.status)) return 'Pago pendiente';
  if (o.status === 'invoiced') return 'Facturado';
  return 'Abierto';
}
function vtexEnvio(o) {
  const li = (o.shippingData && o.shippingData.logisticsInfo) || [];
  const x = li.find((l) => l && l.selectedSla) || li[0] || {};
  return (x.pickupStoreInfo && x.pickupStoreInfo.friendlyName) || x.selectedSla || (x.deliveryChannel === 'pickup-in-point' ? 'Retiro en sucursal' : 'Sin dato de envío');
}
function vtexGeo(o) {
  const a = (o.shippingData && o.shippingData.address) || {};
  return { provincia: a.state || '', localidad: a.city || '', cp: String(a.postalCode || '') };
}

async function ventasVTEX(env, args) {
  const desde = args && args.desde, hasta = (args && args.hasta) || desde;
  const pagina = Math.max(1, parseInt((args && args.pagina) || 1, 10) || 1);
  checkFechas(desde, hasta);
  const ini = new Date(`${desde}T00:00:00.000${TZ}`).toISOString(), fin = new Date(`${hasta}T23:59:59.999${TZ}`).toISOString();
  const q = `orderBy=creationDate,asc&page=${pagina}&per_page=${PAGE}&f_creationDate=${encodeURIComponent(`creationDate:[${ini} TO ${fin}]`)}`;
  const res = await vtexGet(env, '/api/oms/pvt/orders?' + q);
  const paginas = (res.paging && res.paging.pages) || 0, total = (res.paging && res.paging.total) || 0;
  if (paginas > 30) throw new ToolError(`Hay ${total} pedidos entre ${desde} y ${hasta}: VTEX deja leer hasta 30 páginas por consulta. Pedí un rango de fechas más corto.`);
  const ids = (res.list || []).map((o) => o.orderId).filter(Boolean);
  const det = new Map(); const fallas = [];
  await pool(ids, 6, async (id) => { try { det.set(id, await vtexGet(env, '/api/oms/pvt/orders/' + encodeURIComponent(id))); } catch (e) { fallas.push(id); } });
  if (fallas.length && fallas.length === ids.length) throw new ToolError('VTEX no devolvió el detalle de los pedidos. Revisá que la clave de API tenga "View order".');
  const lineas = [];
  for (const id of ids) {
    const o = det.get(id); if (!o) continue;
    const estado = vtexEstado(o), envio = vtexEnvio(o), geo = vtexGeo(o);
    const externo = o.affiliateId ? String(o.affiliateId) : '';
    const n = new Map();
    for (const it of o.items || []) {
      const sku = it.refId || it.sellerSku || it.id || 'sin SKU';
      const k = (n.get(sku) || 0) + 1; n.set(sku, k);
      const unit = (it.sellingPrice ?? it.price ?? 0) / 100;
      lineas.push({ venta: String(o.orderId), n: k, fecha: o.creationDate, estado, estado_vtex: o.status || '', sku: String(sku), titulo: it.name || '', unidades: it.quantity || 1, ingresos: round2(unit * (it.quantity || 1)), envio, marketplace_externo: externo, ...geo });
    }
  }
  return { canal: 'Tienda Randers', desde, hasta, pagina, paginas, total, siguiente_pagina: pagina < paginas ? pagina + 1 : null, ordenes: ids.length, sin_detalle: fallas.length, lineas };
}

// =====================================================================
// Tiendanube (Tienda Bebesit)
// =====================================================================
const TN_API = 'https://api.tiendanube.com/v1';
// Token de "Aplicación a medida" creado en el admin de Tiendanube (secreto TN_ACCESS_TOKEN) + ID de la tienda (TN_STORE_ID)
async function tnGet(env, path, origin) {
  if (!env.TN_STORE_ID || /PEGAR/.test(env.TN_STORE_ID)) throw new ToolError('Falta TN_STORE_ID en wrangler.toml.');
  if (!env.TN_ACCESS_TOKEN) throw new ToolError('Falta el secreto TN_ACCESS_TOKEN en Cloudflare (token de la aplicación a medida de Tiendanube).');
  const tok = env.TN_ACCESS_TOKEN;
  const r = await fetch(`${TN_API}/${env.TN_STORE_ID}${path}`, { headers: { Authentication: 'bearer ' + tok, Authorization: 'Bearer ' + tok, 'User-Agent': `Tablero de ventas Randers (${origin || 'https://workers.dev'})`, accept: 'application/json' } });
  if (r.status === 404) return { vacio: true, data: [] };
  if (r.status === 401 || r.status === 403) throw new ToolError(`Tiendanube respondió ${r.status}: el token no es válido o la aplicación a medida no tiene permiso de Pedidos.`);
  if (r.status === 429) throw new ToolError('Tiendanube pidió esperar (demasiadas consultas). Probá de nuevo en un minuto.');
  if (r.status === 402) throw new ToolError('Tiendanube respondió 402: la tienda o la app tienen un pago pendiente.');
  if (!r.ok) throw new ToolError(`Tiendanube respondió ${r.status} en ${path.split('?')[0]}`);
  return { vacio: false, data: await r.json() };
}
function tnEstado(o) {
  const pago = o.payment_status || '', envio = o.shipping_status || '';
  const enviado = envio === 'fulfilled' || envio === 'shipped' || envio === 'delivered';
  if ((pago === 'refunded' || o.status === 'cancelled') && enviado && (o.paid_at || pago === 'refunded')) return 'Devolución';
  if (o.status === 'cancelled' || pago === 'voided') return 'Cancelada';
  if (pago === 'refunded') return 'Devolución';
  if (pago === 'partially_refunded') return 'Reembolso parcial';
  if (pago === 'pending' || pago === 'abandoned' || pago === 'authorized' || pago === 'partially_paid') return 'Pago pendiente';
  return o.status === 'closed' ? 'Cerrado' : 'Abierto';
}
function tnEnvio(o) {
  const so = o.shipping_option;
  const nombre = (so && typeof so === 'object' ? (so.name || so.code) : so) || o.shipping || '';
  if (o.shipping_pickup_type === 'pickup' && !nombre) return 'Retiro en local';
  return String(nombre || 'Sin dato de envío');
}
async function ventasTN(env, args, origin) {
  const desde = args && args.desde, hasta = (args && args.hasta) || desde;
  const pagina = Math.max(1, parseInt((args && args.pagina) || 1, 10) || 1);
  checkFechas(desde, hasta);
  const POR = 100;
  const ini = new Date(`${desde}T00:00:00.000${TZ}`).toISOString(), fin = new Date(`${hasta}T23:59:59.999${TZ}`).toISOString();
  const q = new URLSearchParams({ created_at_min: ini, created_at_max: fin, per_page: String(POR), page: String(pagina) });
  const { data } = await tnGet(env, '/orders?' + q.toString(), origin);
  const orders = Array.isArray(data) ? data : [];
  const lineas = []; let deML = 0;
  for (const o of orders) {
    // los pedidos que Tiendanube importa de Mercado Libre ya vienen por la API de Mercado Libre
    if (o.storefront === 'meli') { deML++; continue; }
    const estado = tnEstado(o), envio = tnEnvio(o);
    const a = o.shipping_address || {};
    const n = new Map();
    for (const it of o.products || []) {
      const sku = String(it.sku || it.variant_id || it.product_id || 'sin SKU');
      const k = (n.get(sku) || 0) + 1; n.set(sku, k);
      const q2 = Number(it.quantity) || 1;
      lineas.push({ venta: String(o.id), numero: o.number ?? null, n: k, fecha: o.created_at, estado, estado_tn: `${o.status}/${o.payment_status}/${o.shipping_status}`, sku, titulo: String(it.name || ''), unidades: q2, ingresos: round2((Number(it.price) || 0) * q2), envio, origen: o.storefront || '', provincia: a.province || '', localidad: a.city || a.locality || '', cp: String(a.zipcode || '') });
    }
  }
  return { canal: 'Tienda Bebesit', desde, hasta, pagina, ordenes: orders.length, de_mercadolibre: deML, siguiente_pagina: orders.length === POR ? pagina + 1 : null, lineas };
}

// =====================================================================
// estado de las conexiones
// =====================================================================
// =====================================================================
// Mercado Ads: Product Ads (solo lectura)
// =====================================================================
const ADS_PAGE = 50;
const ADS_METRICAS = 'clicks,prints,ctr,cost,cpc,acos,roas,cvr,sov,direct_amount,indirect_amount,total_amount,direct_units_quantity,indirect_units_quantity,units_quantity,organic_units_quantity,organic_units_amount';
const ADS_TIPOS = { PADS: 'Product Ads', BADS: 'Brand Ads', DISPLAY: 'Display' };
let ADS_CTA = null;
async function adsCuentas(env, tipo) {
  try { const r = await mlGet(env, '/advertising/advertisers?product_id=' + tipo, { 'content-type': 'application/json', 'api-version': '1' }); return r.advertisers || []; }
  catch (e) { if (e.status === 404) return []; throw e; } // 404 = ese producto no está habilitado en la cuenta
}
// el permiso se puede haber agregado después de emitir el token: se renueva una vez y se reintenta
let ADS_RENOVADO = 0;
const adsPermiso = (e) => {
  if (e.status !== 401 && e.status !== 403) return e;
  const sc = (ML_TOK && ML_TOK.scope) || '';
  return new ToolError(`Mercado Libre no deja leer la publicidad (${e.status}${e.detalle ? ', ' + e.detalle : ''}). Permisos de la autorización actual: ${sc || 'no informados'}. Si la aplicación ya tiene el permiso de Publicidad guardado, volvé a autorizar la cuenta principal en /auth/start.`);
};
function adsKpi(m) {
  m = m || {}; const n = (k) => Number(m[k]) || 0;
  const cost = n('cost'), clicks = n('clicks'), prints = n('prints'), ventas = n('total_amount'), unid = n('units_quantity');
  // CTR, CPC, ACOS y ROAS se calculan de los totales, así dan igual en un día, una campaña o un período
  return {
    impresiones: prints, clics: clicks, inversion: round2(cost), ingresos_ads: round2(ventas), ingresos_directos: round2(n('direct_amount')), ingresos_indirectos: round2(n('indirect_amount')),
    unidades_ads: unid, unidades_directas: n('direct_units_quantity'), unidades_indirectas: n('indirect_units_quantity'),
    unidades_organicas: n('organic_units_quantity'), ingresos_organicos: round2(n('organic_units_amount')),
    ctr: prints ? round2(clicks / prints * 100) : null, cpc: clicks ? round2(cost / clicks) : null,
    acos: ventas ? round2(cost / ventas * 100) : null, roas: cost ? round2(ventas / cost) : null,
    conversion_informada: m.cvr ?? null, sov_informado: m.sov ?? null
  };
}
async function publicidadML(env, args) {
  try { return await publicidadLeer(env, args); }
  catch (e) {
    if (e.status !== 401 && e.status !== 403) throw e;
    if (Date.now() - ADS_RENOVADO > 60 * 60 * 1000) {
      ADS_RENOVADO = Date.now(); await accessToken(env, true);
      try { return await publicidadLeer(env, args); } catch (e2) { throw adsPermiso(e2); }
    }
    throw adsPermiso(e);
  }
}
async function displayML(env, desde, hasta) {
  const ctas = await adsCuentas(env, 'DISPLAY'); if (!ctas.length) return { canal: 'Mercado Ads (Display)', desde, hasta, filas: [] };
  const h = { 'content-type': 'application/json', 'api-version': '1' }, base = `/advertising/advertisers/${ctas[0].advertiser_id}/display/campaigns`;
  const r = await mlGet(env, base + '?sort_by=end_date&sort_order=desc', h);
  const act = (r.results || []).filter((c) => String(c.start_date || '').slice(0, 10) <= hasta && (!c.end_date || String(c.end_date).slice(0, 10) >= desde)).slice(0, 30);
  const filas = await Promise.all(act.map(async (c) => {
    let m = {}; try { m = await mlGet(env, `${base}/${c.id}/metrics?date_from=${desde}&date_to=${hasta}`, h); } catch (e) { if (e.status !== 404 && e.status !== 400) throw e; }
    return { id: c.id, campana: c.name || '', marca: marcaDe(c.name), tipo: c.type || '', estado: c.status || '', inicio: String(c.start_date || '').slice(0, 10), fin: String(c.end_date || '').slice(0, 10), dias: (m.metrics || []).map((x) => {
      const e = x.event_time || {}; // ventas atribuidas según la fecha del anuncio visto
      return { fecha: String(x.date || '').slice(0, 10), impresiones: Number(x.prints) || 0, clics: Number(x.clicks) || 0, inversion: round2(Number(x.consumed_budget) || 0), ingresos_ads: round2(Number(e.direct_amount) || 0), unidades_ads: Number(e.units_quantity) || 0 };
    }).filter((x) => x.impresiones || x.inversion || x.ingresos_ads) };
  }));
  return { canal: 'Mercado Ads (Display)', cuenta: ctas[0].advertiser_id, desde, hasta, total: (r.results || []).length, filas };
}
async function publicidadLeer(env, args) {
  const nivel = (args && args.nivel) || 'dia';
  if (!['cuentas', 'dia', 'campanas', 'campanas_dia', 'anuncios', 'display'].includes(nivel)) throw new ToolError('"nivel" tiene que ser cuentas, dia, campanas, campanas_dia, anuncios o display.');
    if (nivel === 'cuentas') {
      const cuentas = [];
      for (const t of Object.keys(ADS_TIPOS)) for (const a of await adsCuentas(env, t)) cuentas.push({ tipo: ADS_TIPOS[t], id: a.advertiser_id, sitio: a.site_id, nombre: a.advertiser_name || a.account_name || '' });
      return { cuentas };
    }
    const desde = args && args.desde, hasta = (args && args.hasta) || desde;
    checkFechas(desde, hasta);
    if ((Date.parse(hasta) - Date.parse(desde)) / 86400000 >= 90) throw new ToolError('Mercado Ads informa hasta 90 días para atrás: pedí un rango más corto.');
    if (nivel === 'display') return displayML(env, desde, hasta);
    if (!ADS_CTA) ADS_CTA = await adsCuentas(env, 'PADS');
    const ctas = ADS_CTA.filter((a) => a.site_id === 'MLA'); if (!ctas.length) { ADS_CTA = null; throw new ToolError('Esta cuenta de Mercado Libre no tiene Product Ads habilitado (Mi perfil > Publicidad).'); }
    const cuenta = args && args.cuenta ? ctas.find((a) => String(a.advertiser_id) === String(args.cuenta)) : ctas[0];
    if (!cuenta) throw new ToolError('No encontré esa cuenta de publicidad.');
    if (nivel === 'campanas_dia') {
      // una consulta por día: así se puede armar cualquier período y separar las marcas por el nombre de la campaña
      const dias = []; for (let t = Date.parse(desde); t <= Date.parse(hasta); t += 86400000) dias.push(new Date(t).toISOString().slice(0, 10));
      if (dias.length > 10) throw new ToolError('Para "campanas_dia" pedí hasta 10 días por vez.');
      const porDia = await Promise.all(dias.map(async (d) => {
        const out = []; let off = 0, total = 1;
        while (off < total && off < 500) {
          const q = new URLSearchParams({ limit: String(ADS_PAGE), offset: String(off), date_from: d, date_to: d, metrics: ADS_METRICAS });
          const r = await mlGet(env, `/advertising/${cuenta.site_id}/advertisers/${cuenta.advertiser_id}/product_ads/campaigns/search?` + q.toString(), { 'api-version': '2' });
          const res = r.results || []; total = (r.paging && r.paging.total) || res.length; if (!res.length) break; off += res.length;
          for (const x of res) { const k = adsKpi(x.metrics || x); if (k.impresiones || k.inversion || k.ingresos_ads || k.unidades_ads) out.push({ fecha: d, id: x.id, campana: x.name || '', marca: marcaDe(x.name), estado: x.status || '', ...k }); }
        }
        return out;
      }));
      return { canal: 'Mercado Ads (Product Ads)', cuenta: cuenta.advertiser_id, nivel, desde, hasta, filas: porDia.flat() };
    }
    const offset = Math.max(0, parseInt((args && args.offset) || 0, 10) || 0);
    const limit = nivel === 'dia' ? 100 : ADS_PAGE;
    const q = new URLSearchParams({ limit: String(limit), offset: String(offset), date_from: desde, date_to: hasta, metrics: ADS_METRICAS });
    if (nivel === 'dia') q.set('aggregation_type', 'DAILY');
    if (nivel === 'anuncios') { q.set('sort_by', 'cost'); q.set('sort', 'desc'); } // los de más inversión primero
    const rec = nivel === 'anuncios' ? 'ads' : 'campaigns';
    const r = await mlGet(env, `/advertising/${cuenta.site_id}/advertisers/${cuenta.advertiser_id}/product_ads/${rec}/search?` + q.toString(), { 'api-version': '2' });
    const res = r.results || [];
    const filas = res.map((x) => {
      const k = adsKpi(x.metrics || x);
      if (nivel === 'dia') return { fecha: String(x.date || '').slice(0, 10), ...k };
      if (nivel === 'campanas') return { id: x.id, campana: x.name || '', estado: x.status || '', estrategia: x.strategy || '', presupuesto: x.budget ?? null, roas_objetivo: x.roas_target ?? null, ...k };
      return { mla: String(x.item_id || x.id || '').toUpperCase(), titulo: x.title || '', campana_id: x.campaign_id ?? null, estado: x.status || '', ...k };
    });
    const total = (r.paging && r.paging.total) || filas.length, next = offset + res.length;
    return { canal: 'Mercado Ads (Product Ads)', cuenta: cuenta.advertiser_id, cuentas: ctas.length, nivel, desde, hasta, total, siguiente_offset: res.length && next < total ? next : null, filas };
}

// =====================================================================
// Pauta fuera de Mercado Libre: Google Ads, Meta y Analytics (solo lectura)
// =====================================================================
const GADS_API = 'https://googleads.googleapis.com/v26';
const META_API = 'https://graph.facebook.com/v27.0';
const GA4_API = 'https://analyticsdata.googleapis.com/v1beta';
const soloNum = (x) => String(x || '').replace(/\D/g, '');
// una sola cuenta publicitaria para las dos marcas: se separan por el nombre de la campaña
const marcaDe = (nombre) => { const b = /bebesit/i.test(nombre || ''), r = /randers/i.test(nombre || ''); return b && !r ? 'Bebesit' : r && !b ? 'Randers' : 'Sin marca'; };
function kpiPauta({ impresiones, clics, inversion, conversiones, ingresos }) {
  const n = (v) => Number(v) || 0; const i = n(impresiones), c = n(clics), g = n(inversion), k = n(conversiones), v = n(ingresos);
  return { impresiones: i, clics: c, inversion: round2(g), conversiones: round2(k), ingresos: round2(v), ctr: i ? round2(c / i * 100) : null, cpc: c ? round2(g / c) : null, cpm: i ? round2(g / i * 1000) : null, cpa: k ? round2(g / k) : null, roas: g ? round2(v / g) : null };
}
// Analytics con el usuario de Google que lo autoriza: sirve cuando no se puede dar acceso a la cuenta de servicio.
// Pide un solo permiso, el de lectura de Analytics.
const GA_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
const googleRedirect = (url) => url.origin + '/auth/google/callback';
async function googleStart(url, env) {
  if (!safeEqual(url.searchParams.get('k') || '', env.MCP_KEY || '')) return html('Falta la clave', '<p>Abrí este enlace con <code>?k=TU_MCP_KEY</code> al final.</p>', 403);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return html('Falta la credencial de Google', '<p>Cargá <code>GOOGLE_CLIENT_ID</code> y <code>GOOGLE_CLIENT_SECRET</code> como secretos en Cloudflare.</p>', 400);
  const state = crypto.randomUUID();
  await env.KV.put('google_state', state, { expirationTtl: 600 });
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  const q = { response_type: 'code', client_id: env.GOOGLE_CLIENT_ID.trim(), redirect_uri: googleRedirect(url), scope: GA_SCOPE, access_type: 'offline', prompt: 'consent', state };
  for (const k of Object.keys(q)) u.searchParams.set(k, q[k]);
  return Response.redirect(u.toString(), 302);
}
async function googleOAuth(env, params) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID.trim(), client_secret: env.GOOGLE_CLIENT_SECRET.trim(), ...params }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new ToolError('Google rechazó la autorización: ' + (j.error_description || j.error || r.status) + '. Repetila en /auth/google/start.');
  return j;
}
async function googleCallback(url, env) {
  const code = url.searchParams.get('code'), state = url.searchParams.get('state') || '';
  const saved = await env.KV.get('google_state');
  if (!saved || !safeEqual(state, saved)) return html('El enlace venció', '<p>Pasaron más de 10 minutos o el enlace no es el último. Volvé a abrir <code>/auth/google/start?k=…</code>.</p>', 400);
  if (!code) return html('Autorización cancelada', `<p>Google no devolvió el código: <b>${esc(url.searchParams.get('error') || 'sin detalle')}</b>.</p>`, 400);
  await env.KV.delete('google_state');
  let j; try { j = await googleOAuth(env, { grant_type: 'authorization_code', code, redirect_uri: googleRedirect(url) }); } catch (e) { return html('No se pudo conectar', `<p>${esc(e.message)}</p>`, 400); }
  if (!String(j.scope || '').split(' ').includes(GA_SCOPE) || !j.refresh_token) return html('Falta el permiso', '<p>Volvé a intentar y dejá marcado el permiso para ver los datos de Google Analytics.</p>', 400);
  await env.KV.put('google_refresh', j.refresh_token); GA_REFRESH = j.refresh_token; G_TOK.delete(GA_SCOPE);
  return html('Analytics conectado', '<p>Listo: el tablero ya puede leer Google Analytics con tu usuario (solo lectura).</p><p>Ya podés cerrar esta pestaña.</p>');
}
let GA_REFRESH = null;
const G_TOK = new Map();
async function googleToken(env, scope) {
  const m = G_TOK.get(scope); if (m && Date.now() < m.vence) return m.token;
  if (scope === GA_SCOPE && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    if (!GA_REFRESH) GA_REFRESH = await env.KV.get('google_refresh');
    if (GA_REFRESH) {
      let j; try { j = await googleOAuth(env, { grant_type: 'refresh_token', refresh_token: GA_REFRESH }); } catch (e) { GA_REFRESH = null; throw e; }
      G_TOK.set(scope, { token: j.access_token, vence: Date.now() + ((j.expires_in || 3600) - 120) * 1000 });
      return j.access_token;
    }
    if (!env.GOOGLE_SA_KEY) throw new ToolError('Falta autorizar Analytics: abrí TU_URL/auth/google/start?k=TU_MCP_KEY.');
  }
  if (!env.GOOGLE_SA_KEY) throw new ToolError('Falta conectar Google: cargá en Cloudflare la credencial (LEEME, "Pauta").');
  let k; try { k = JSON.parse(env.GOOGLE_SA_KEY); } catch (e) { k = null; }
  if (!k || !k.client_email || !k.private_key) throw new ToolError('GOOGLE_SA_KEY no es válido: pegá el contenido completo del archivo JSON de la cuenta de servicio.');
  const now = Math.floor(Date.now() / 1000), txt = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const cuerpo = txt({ alg: 'RS256', typ: 'JWT' }) + '.' + txt({ iss: k.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  let firma;
  try {
    const der = Uint8Array.from(atob(k.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    firma = b64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(cuerpo))));
  } catch (e) { throw new ToolError('GOOGLE_SA_KEY tiene la clave privada incompleta: volvé a pegar el archivo JSON entero.'); }
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: cuerpo + '.' + firma }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new ToolError('Google rechazó la cuenta de servicio: ' + (j.error_description || j.error || r.status));
  G_TOK.set(scope, { token: j.access_token, vence: Date.now() + ((j.expires_in || 3600) - 120) * 1000 });
  return j.access_token;
}
async function googlePost(env, scope, url, body, extra) {
  const r = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + await googleToken(env, scope), 'content-type': 'application/json', ...(extra || {}) }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = (Array.isArray(j) ? j[0] : j).error || {}; const cod = [];
    for (const d of e.details || []) for (const x of d.errors || []) cod.push(Object.values(x.errorCode || {}).join('/') + (x.message ? ': ' + x.message : ''));
    throw new ToolError(`Google respondió ${r.status}: ${(cod.join(' | ') || e.message || 'sin detalle').slice(0, 400)}`);
  }
  return j;
}
async function googleAds(env, args) {
  const desde = args && args.desde, hasta = (args && args.hasta) || desde; checkFechas(desde, hasta);
  const cta = soloNum(env.GOOGLE_ADS_CUSTOMER_ID); if (!cta) throw new ToolError('Falta el número de cuenta de Google Ads (GOOGLE_ADS_CUSTOMER_ID).');
  const dia = ((args && args.nivel) || 'dia') === 'dia';
  const query = `SELECT ${dia ? 'segments.date, ' : ''}campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, customer.currency_code, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${desde}' AND '${hasta}' AND metrics.impressions > 0 ORDER BY ${dia ? 'segments.date' : 'metrics.cost_micros DESC'}`;
  const login = soloNum(env.GOOGLE_ADS_LOGIN_ID);
  const r = await googlePost(env, 'https://www.googleapis.com/auth/adwords', `${GADS_API}/customers/${cta}/googleAds:search`, { query, ...(args && args.pagina ? { pageToken: String(args.pagina) } : {}) }, login ? { 'login-customer-id': login } : null);
  let moneda = null;
  const filas = (r.results || []).map((x) => {
    const c = x.campaign || {}, m = x.metrics || {}; moneda = (x.customer && x.customer.currencyCode) || moneda;
    return { ...(dia ? { fecha: x.segments && x.segments.date } : {}), campana_id: String(c.id || ''), campana: c.name || '', marca: marcaDe(c.name), tipo: c.advertisingChannelType || '', estado: c.status || '', ...kpiPauta({ impresiones: m.impressions, clics: m.clicks, inversion: (Number(m.costMicros) || 0) / 1e6, conversiones: m.conversions, ingresos: m.conversionsValue }) };
  });
  return { canal: 'Google Ads', desde, hasta, moneda, siguiente_pagina: r.nextPageToken || null, filas };
}
// Meta repite la misma compra con varios nombres: se toma uno solo, en este orden
const META_COMPRA = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'];
const metaVal = (arr) => { for (const t of META_COMPRA) { const x = (arr || []).find((a) => a.action_type === t); if (x) return Number(x.value) || 0; } return 0; };
async function metaAds(env, args) {
  const desde = args && args.desde, hasta = (args && args.hasta) || desde; checkFechas(desde, hasta);
  const cta = soloNum(env.META_AD_ACCOUNT_ID);
  if (!env.META_ACCESS_TOKEN || !cta) throw new ToolError('Falta conectar Meta: META_ACCESS_TOKEN (secreto) y META_AD_ACCOUNT_ID (LEEME, "Pauta").');
  const dia = ((args && args.nivel) || 'dia') === 'dia';
  const q = new URLSearchParams({ level: 'campaign', time_range: JSON.stringify({ since: desde, until: hasta }), fields: 'campaign_id,campaign_name,account_currency,impressions,reach,clicks,inline_link_clicks,spend,actions,action_values', limit: '200' });
  if (dia) q.set('time_increment', '1');
  if (args && args.pagina) q.set('after', String(args.pagina));
  const r = await fetch(`${META_API}/act_${cta}/insights?` + q.toString(), { headers: { authorization: 'Bearer ' + env.META_ACCESS_TOKEN } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new ToolError(`Meta respondió ${r.status}: ${String((j.error && j.error.message) || 'sin detalle').slice(0, 300)}`);
  let moneda = null;
  const filas = (j.data || []).map((x) => {
    moneda = x.account_currency || moneda;
    return { ...(dia ? { fecha: x.date_start } : {}), campana_id: x.campaign_id, campana: x.campaign_name || '', marca: marcaDe(x.campaign_name), alcance: Number(x.reach) || 0, clics_enlace: Number(x.inline_link_clicks) || 0, ...kpiPauta({ impresiones: x.impressions, clics: x.clicks, inversion: x.spend, conversiones: metaVal(x.actions), ingresos: metaVal(x.action_values) }) };
  });
  const pg = j.paging || {};
  return { canal: 'Meta Ads', desde, hasta, moneda, siguiente_pagina: pg.next && pg.cursors ? pg.cursors.after : null, filas };
}
async function analytics(env, args) {
  const desde = args && args.desde, hasta = (args && args.hasta) || desde; checkFechas(desde, hasta);
  const props = String(env.GA4_PROPIEDADES || '').split(',').map((x) => x.split(':').map((y) => y.trim())).filter((x) => x.length === 2 && /^\d+$/.test(x[1]));
  if (!props.length) throw new ToolError('Faltan las propiedades de Analytics (GA4_PROPIEDADES, por ejemplo "Randers:123456,Bebesit:654321").');
  const p = props.find((x) => x[0].toLowerCase() === String((args && args.marca) || '').toLowerCase());
  if (!p) throw new ToolError('Pasá "marca": ' + props.map((x) => x[0]).join(' o ') + '.');
  const pauta = args && args.nivel === 'pauta';
  const dims = pauta ? ['date', 'sessionSourceMedium', 'sessionCampaignName'] : ((args && args.nivel) || 'dia') === 'dia' ? ['date', 'sessionDefaultChannelGroup'] : ['sessionDefaultChannelGroup', 'sessionSourceMedium', 'sessionCampaignName'];
  // pauta: costo, clics e impresiones que Analytics recibe de Google Ads vinculado o de costos importados
  const mets = pauta ? ['advertiserAdCost', 'advertiserAdClicks', 'advertiserAdImpressions', 'sessions', 'transactions', 'purchaseRevenue'] : ['sessions', 'totalUsers', 'newUsers', 'engagedSessions', 'addToCarts', 'checkouts', 'transactions', 'purchaseRevenue'];
  const nombres = { date: 'fecha', sessionDefaultChannelGroup: 'canal', sessionSourceMedium: 'fuente_medio', sessionCampaignName: 'campana', sessions: 'sesiones', totalUsers: 'usuarios', newUsers: 'usuarios_nuevos', engagedSessions: 'sesiones_con_interaccion', addToCarts: 'agregados_al_carrito', checkouts: 'inicios_de_compra', transactions: 'compras', purchaseRevenue: 'ingresos', advertiserAdCost: 'inversion', advertiserAdClicks: 'clics', advertiserAdImpressions: 'impresiones' };
  const offset = Math.max(0, parseInt((args && args.offset) || 0, 10) || 0), limit = 1000;
  const r = await googlePost(env, GA_SCOPE, `${GA4_API}/properties/${p[1]}:runReport`, { ...(pauta ? { metricFilter: { filter: { fieldName: 'advertiserAdImpressions', numericFilter: { operation: 'GREATER_THAN', value: { int64Value: '0' } } } } } : {}), dateRanges: [{ startDate: desde, endDate: hasta }], dimensions: dims.map((name) => ({ name })), metrics: mets.map((name) => ({ name })), limit: String(limit), offset: String(offset), orderBys: [dims[0] === 'date' ? { dimension: { dimensionName: 'date' } } : { metric: { metricName: 'sessions' }, desc: true }] });
  const filas = (r.rows || []).map((x) => {
    const o = {}; dims.forEach((d, i) => { const v = x.dimensionValues[i].value; o[nombres[d]] = d === 'date' ? v.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3') : v; });
    mets.forEach((m, i) => { o[nombres[m]] = round2(Number(x.metricValues[i].value) || 0); });
    o.conversion = o.sesiones ? round2(o.compras / o.sesiones * 100) : null; return o;
  });
  const total = r.rowCount || 0, next = offset + filas.length;
  return { canal: 'Google Analytics', marca: p[0], desde, hasta, moneda: (r.metadata && r.metadata.currencyCode) || null, total, siguiente_offset: filas.length && next < total ? next : null, filas };
}

async function estado(env) {
  const out = { mercadolibre: null, vtex: null };
  try { const me = await mlGet(env, '/users/me'); out.mercadolibre = { conectado: true, usuario: me.nickname }; }
  catch (e) { out.mercadolibre = { conectado: false, mensaje: e.message }; }
  try { vtexBase(env); await vtexGet(env, '/api/oms/pvt/orders?per_page=1&page=1'); out.vtex = { conectado: true, cuenta: env.VTEX_ACCOUNT }; }
  catch (e) { out.vtex = { conectado: false, mensaje: e.message }; }
  try { await tnGet(env, '/orders?per_page=1'); out.tiendanube = { conectado: true, tienda: env.TN_STORE_ID }; }
  catch (e) { out.tiendanube = { conectado: false, mensaje: e.message }; }
  return out;
}

// =====================================================================
// MCP (Streamable HTTP, sin sesión)
// =====================================================================
const RANGO = { desde: { type: 'string', description: 'Fecha inicial AAAA-MM-DD (hora de Argentina)' }, hasta: { type: 'string', description: 'Fecha final AAAA-MM-DD, incluida. Si falta, es igual a desde.' } };
const TOOLS = [
  {
    name: 'ventas_mercadolibre', title: 'Ventas de Mercado Libre',
    description: `Ventas de Mercado Libre (una línea por producto) creadas entre "desde" y "hasta", de a ${PAGE} órdenes por llamada, con tipo de envío y provincia/localidad/CP de entrega. Si "siguiente_offset" no es null, volvé a llamar con ese offset.`,
    inputSchema: { type: 'object', properties: { ...RANGO, offset: { type: 'integer', minimum: 0, description: 'Para paginar: el siguiente_offset de la respuesta anterior.' } }, required: ['desde'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'ventas_vtex', title: 'Ventas de Tienda Randers (VTEX)',
    description: `Pedidos de la tienda VTEX (una línea por producto) creados entre "desde" y "hasta", de a ${PAGE} pedidos por página, con estado, tipo de envío y provincia/localidad/CP de entrega. Si "siguiente_pagina" no es null, volvé a llamar con esa página. VTEX lee hasta 30 páginas por rango: usá rangos de un mes o menos.`,
    inputSchema: { type: 'object', properties: { ...RANGO, pagina: { type: 'integer', minimum: 1, description: 'Para paginar: la siguiente_pagina de la respuesta anterior.' } }, required: ['desde'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'publicaciones_mercadolibre', title: 'Publicaciones de Mercado Libre',
    description: `Publicaciones de la cuenta (de a ${PUB_PAGE}) con sus SKUs, tipo, campañas de cuotas y el % de costo de financiación (financing_add_on_fee de listing_prices). Pasá estado "active" o "paused"; si "scroll" no es null, volvé a llamar con ese scroll hasta que venga null.`,
    inputSchema: { type: 'object', properties: { estado: { type: 'string', enum: ['active', 'paused'] }, scroll: { type: 'string', description: 'El scroll de la respuesta anterior.' } } },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'diagnostico_publicacion', title: 'Diagnóstico de una publicación',
    description: 'Para revisar de dónde sale el % de financiación de un MLA: devuelve sus tags, sale_terms, campañas y el detalle de costos de listing_prices con y sin la campaña.',
    inputSchema: { type: 'object', properties: { mla: { type: 'string' } }, required: ['mla'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'ventas_tiendanube', title: 'Ventas de Tienda Bebesit (Tiendanube)',
    description: 'Pedidos de Tiendanube (una línea por producto) creados entre "desde" y "hasta", de a 100 pedidos por página, con estado, tipo de envío y provincia/localidad/CP de entrega. Si "siguiente_pagina" no es null, volvé a llamar con esa página. No incluye los pedidos que Tiendanube importa de Mercado Libre.',
    inputSchema: { type: 'object', properties: { ...RANGO, pagina: { type: 'integer', minimum: 1 } }, required: ['desde'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'publicidad_mercadolibre', title: 'Publicidad de Mercado Libre (Mercado Ads)',
    description: 'KPIs de Product Ads: impresiones, clics, inversión, ingresos por publicidad (directos e indirectos), unidades, CTR, CPC, ACOS y ROAS. "nivel": "dia" (total por día), "campanas" (total del período), "campanas_dia" (cada campaña por día, hasta 10 días por vez), "anuncios" (por MLA, de mayor a menor inversión), "display" (campañas de Display) o "cuentas" (qué productos de publicidad tiene la cuenta). Hasta 90 días para atrás. Si "siguiente_offset" no es null, volvé a llamar con ese offset.',
    inputSchema: { type: 'object', properties: { nivel: { type: 'string', enum: ['dia', 'campanas', 'campanas_dia', 'anuncios', 'display', 'cuentas'] }, ...RANGO, offset: { type: 'integer', minimum: 0 }, cuenta: { type: 'string', description: 'ID de la cuenta de publicidad, si hay más de una.' } } },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'publicidad_google', title: 'Google Ads',
    description: 'KPIs de Google Ads por campaña: impresiones, clics, inversión, conversiones, ingresos, CTR, CPC, CPA y ROAS, con la marca según el nombre de la campaña. "nivel": "dia" (cada campaña por día) o "campanas" (total del período). Si "siguiente_pagina" no es null, volvé a llamar con ese valor en "pagina".',
    inputSchema: { type: 'object', properties: { nivel: { type: 'string', enum: ['dia', 'campanas'] }, ...RANGO, pagina: { type: 'string' } }, required: ['desde'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'publicidad_meta', title: 'Meta Ads (Facebook e Instagram)',
    description: 'KPIs de Meta Ads por campaña: impresiones, alcance, clics, inversión, compras, ingresos, CTR, CPC, CPM, CPA y ROAS, con la marca según el nombre de la campaña. "nivel": "dia" (cada campaña por día) o "campanas" (total del período). Si "siguiente_pagina" no es null, volvé a llamar con ese valor en "pagina".',
    inputSchema: { type: 'object', properties: { nivel: { type: 'string', enum: ['dia', 'campanas'] }, ...RANGO, pagina: { type: 'string' } }, required: ['desde'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'analitica_web', title: 'Google Analytics 4',
    description: 'Tráfico y embudo de la tienda de una marca: sesiones, usuarios, carritos, inicios de compra, compras, ingresos y conversión. "nivel": "dia" (por día y canal), "fuentes" (por canal, fuente/medio y campaña) o "pauta" (inversión, clics e impresiones por día y campaña, si Analytics tiene vinculado Google Ads). Si "siguiente_offset" no es null, volvé a llamar con ese offset.',
    inputSchema: { type: 'object', properties: { marca: { type: 'string', enum: ['Randers', 'Bebesit'] }, nivel: { type: 'string', enum: ['dia', 'fuentes', 'pauta'] }, ...RANGO, offset: { type: 'integer', minimum: 0 } }, required: ['marca', 'desde'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'estado_conexion', title: 'Estado de las conexiones',
    description: 'Dice si Mercado Libre y VTEX están conectados.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true }
  }
];

async function mcp(req, env) {
  let body;
  try { body = await req.json(); } catch (e) { return rpcJson({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido' } }); }
  const msgs = Array.isArray(body) ? body : [body];
  const out = [];
  const origin = new URL(req.url).origin;
  for (const m of msgs) { const r = await handle(m, env, origin); if (r) out.push(r); }
  if (!out.length) return new Response(null, { status: 202 });
  return rpcJson(Array.isArray(body) ? out : out[0]);
}

async function handle(m, env, origin) {
  if (!m || typeof m !== 'object') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Pedido inválido' } };
  const { id, method, params } = m;
  if (id === undefined || id === null) return null; // notificación
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      return ok({ protocolVersion: (params && params.protocolVersion) || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'ventas-randers', version: '2.6.1' }, instructions: 'Ventas de Mercado Libre, de la tienda VTEX (Tienda Randers) y de Tiendanube (Tienda Bebesit). Fechas AAAA-MM-DD en hora de Argentina; paginá con siguiente_offset (Mercado Libre) o siguiente_pagina (VTEX).' });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name; const args = (params && params.arguments) || {};
      try {
        let data;
        if (name === 'ventas_mercadolibre') data = await ventasML(env, args);
        else if (name === 'ventas_vtex') data = await ventasVTEX(env, args);
        else if (name === 'ventas_tiendanube') data = await ventasTN(env, args, origin);
        else if (name === 'publicaciones_mercadolibre') data = await publicacionesML(env, args);
        else if (name === 'diagnostico_publicacion') data = await diagnosticoML(env, args);
        else if (name === 'publicidad_mercadolibre') data = await publicidadML(env, args);
        else if (name === 'publicidad_google') data = await googleAds(env, args);
        else if (name === 'publicidad_meta') data = await metaAds(env, args);
        else if (name === 'analitica_web') data = await analytics(env, args);
        else if (name === 'estado_conexion') data = await estado(env);
        else return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Herramienta desconocida: ' + name } };
        return ok({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
      } catch (e) {
        const msg = e instanceof ToolError ? e.message : 'Error inesperado: ' + (e && e.message || e);
        return ok({ content: [{ type: 'text', text: msg }], isError: true });
      }
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Método no soportado: ' + method } };
  }
}

// =====================================================================
// utilidades
// =====================================================================
function checkFechas(desde, hasta) {
  const ok = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  if (!ok(desde) || !ok(hasta)) throw new ToolError('Usá fechas con formato AAAA-MM-DD en "desde" y "hasta".');
  if (hasta < desde) throw new ToolError('"hasta" no puede ser anterior a "desde".');
}
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const round2 = (x) => Math.round(x * 100) / 100;
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; await fn(items[k]); } }));
}
function rpcJson(obj) { return new Response(JSON.stringify(obj), { headers: { 'content-type': 'application/json' } }); }
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !a.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0;
}
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
async function statusPage(env) {
  const ml = !!(await env.KV.get('tokens')); const nick = await env.KV.get('nickname');
  const vt = !!(env.VTEX_ACCOUNT && !/PEGAR/.test(env.VTEX_ACCOUNT) && env.VTEX_APP_KEY && env.VTEX_APP_TOKEN);
  const tn = !!(env.TN_STORE_ID && !/PEGAR/.test(env.TN_STORE_ID) && env.TN_ACCESS_TOKEN);
  const fila = (ok, txt) => `<li>${ok ? '✅' : '⬜'} ${txt}</li>`;
  return html('Ventas Randers', `<ul style="list-style:none;padding:0">${fila(ml, 'Mercado Libre' + (ml && nick ? ': <b>' + esc(nick) + '</b>' : ml ? ' autorizado' : ': falta autorizar (abrí <code>/auth/start?k=TU_MCP_KEY</code>)'))}${fila(vt, 'VTEX' + (vt ? ': <b>' + esc(env.VTEX_ACCOUNT) + '</b> (credenciales cargadas)' : ': faltan la cuenta o las credenciales'))}${fila(tn, 'Tiendanube' + (tn ? ': tienda <b>' + esc(env.TN_STORE_ID) + '</b> (token cargado)' : ': falta el token (secreto TN_ACCESS_TOKEN)'))}</ul>`);
}
function html(title, body, status = 200) {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><body style="font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;line-height:1.5"><h1 style="font-size:22px">${esc(title)}</h1>${body}</body>`, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
}
