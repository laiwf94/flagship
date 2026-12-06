# Edge worker example

A Workers-style fetch handler on `@flagship/edge` (`worker.ts`), run locally by workerd, the
open-source runtime behind Cloudflare Workers.

```console
$ pnpm install
$ FLAGSHIP_SDK_KEY=fss_... FLAGSHIP_URL=http://localhost:8080 node serve.ts
[edge] worker bundled: 44962 bytes; workerd on http://127.0.0.1:8787
$ curl 'http://127.0.0.1:8787/summary?flag=new-checkout'
{"flag":"new-checkout","on":260,"users":1000,"digest":"79235e2d01fa12f5","version":5,…}
$ curl 'http://127.0.0.1:8787/?flag=new-checkout&user=8'
{"user":"user-8","value":true,"variant":"on","reason":"SPLIT"}
```

`serve.ts` bundles the worker with rolldown into one module with every dependency inlined,
as a deploy would, and starts workerd with `FLAGSHIP_SDK_KEY`, `FLAGSHIP_URL` and
`FLAGSHIP_MAX_AGE_MS` as bindings on `PORT` (8787). The client lives as long as the isolate,
keeps the last good ruleset in the Cache API for cold starts, refreshes it in the background
once it is older than `FLAGSHIP_MAX_AGE_MS` (30 s by default), and sends each request's
exposures through `ctx.waitUntil`. To deploy it on Workers, export `worker.ts` as the entry
point and set the key as a secret. `../runtimes.sh` runs it in the demo.
