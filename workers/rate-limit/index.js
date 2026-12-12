// Bare's rate limiter. Cloudflare Pages Functions can't hold a rate-limiting binding, so this Worker holds it and the
// bare-shop Pages project calls it through a service binding (RATE_LIMITER). It has no public URL (workers_dev and
// preview URLs are off), so nothing else can reach it. The key is a keyed hash of the visitor's IP address, never the
// address itself; Cloudflare keeps each count for one minute.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const limiter = { auth: env.AUTH, api: env.API }[url.searchParams.get('kind')];
    const key = url.searchParams.get('key') || '';
    if (!limiter || !/^[0-9a-f]{32}$/.test(key)) return new Response(null, { status: 400 });
    const { success } = await limiter.limit({ key });
    return new Response(null, { status: success ? 204 : 429 });
  },
};
