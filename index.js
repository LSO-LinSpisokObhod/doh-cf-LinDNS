// SPDX-License-Identifier: 0BSD

const providers = {
  cloudflare: {
    doh:  'https://one.one.one.one/dns-query',
    json: 'https://one.one.one.one/dns-query',
  },
  google: {
    doh:  'https://dns.google/dns-query',
    json: 'https://dns.google/resolve',
  },
  quad9: {
    doh:  'https://dns10.quad9.net/dns-query',
    json: 'https://dns10.quad9.net/dns-query',
  },
};

const contype   = 'application/dns-message';
const jstontype = 'application/dns-json';
const r404 = new Response('Not Found', { status: 404 });

export default {
  async fetch(request) {
    return handleRequest(request);
  },
};

async function handleRequest(request) {
  const { method, headers, url } = request;
  const { searchParams, pathname } = new URL(url);

  // Разбор пути: "/", "/dns-query", "/<provider>", "/<provider>/dns-query"
  const segs = pathname.split('/').filter(Boolean);
  let explicit = null;
  if (segs.length > 0) {
    if (segs[0] === 'dns-query') {
      if (segs.length > 1) return r404;
    } else if (Object.prototype.hasOwnProperty.call(providers, segs[0])) {
      explicit = segs[0];
      if (segs.length > 1 && segs[1] !== 'dns-query') return r404;
      if (segs.length > 2) return r404;
    } else {
      return r404;
    }
  }
  // ?provider=X переопределяет путь и отключает гонку
  const qp = searchParams.get('provider');
  if (qp) {
    if (!Object.prototype.hasOwnProperty.call(providers, qp)) return r404;
    explicit = qp;
  }
  const race = explicit === null;

  // 1) GET wire-format
  if (method === 'GET' && searchParams.has('dns')) {
    const b64 = searchParams.get('dns');
    return run(explicit, race, (p, signal) => {
      const t = new URL(p.doh);
      t.searchParams.set('dns', b64);
      return fetch(t.toString(), {
        method: 'GET',
        headers: { 'Accept': contype },
        signal,
      });
    });
  }

  // 2) POST wire-format — тело буферизуем один раз (переиспользуемый стрим нельзя)
  if (method === 'POST' && headers.get('content-type') === contype) {
    const len = parseInt(headers.get('content-length') || '0', 10);
    if (len > 65535) return new Response('Payload too large', { status: 413 });
    const body = await request.arrayBuffer();
    return run(explicit, race, (p, signal) => fetch(p.doh, {
      method: 'POST',
      headers: { 'Accept': contype, 'Content-Type': contype },
      body,
      signal,
    }));
  }

  // 3) GET JSON API
  if (method === 'GET' && (headers.get('Accept') || '').includes(jstontype)) {
    const params = [];
    for (const [k, v] of searchParams) if (k !== 'provider') params.push([k, v]);
    return run(explicit, race, (p, signal) => {
      const t = new URL(p.json);
      for (const [k, v] of params) t.searchParams.set(k, v);
      return fetch(t.toString(), {
        method: 'GET',
        headers: { 'Accept': jstontype },
        signal,
      });
    });
  }

  return r404;
}

// explicit: имя провайдера или null
// race: true — параллельный опрос всех, побеждает первый успешный
async function run(explicit, race, mkFetch) {
  if (!race) {
    try {
      const res = await mkFetch(providers[explicit], undefined);
      return withProviderHeader(res, explicit);
    } catch (e) {
      return new Response('Upstream failed: ' + e.message, { status: 502 });
    }
  }

  const names = Object.keys(providers);
  const controllers = names.map(() => new AbortController());
  const promises = names.map((name, i) =>
    mkFetch(providers[name], controllers[i].signal).then(res => {
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        throw new Error(`${name}: HTTP ${res.status}`);
      }
      return { name, res };
    })
  );

  try {
    const { name, res } = await Promise.any(promises);
    // отменяем проигравших, чтобы не тянуть их тела зря
    names.forEach((n, i) => { if (n !== name) controllers[i].abort(); });
    return withProviderHeader(res, name);
  } catch (e) {
    const msgs = e && e.errors
      ? e.errors.map(x => x.message).join('; ')
      : e.message;
    return new Response('All upstreams failed: ' + msgs, { status: 502 });
  }
}

function withProviderHeader(res, name) {
  const h = new Headers(res.headers);
  h.set('X-DNS-Provider', name);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: h,
  });
}
