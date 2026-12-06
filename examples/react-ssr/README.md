# React server rendering example

A Node server (`src/server.ts`) that renders a React page with `@flagship/node` and
`@flagship/react`, and a browser side (`src/client.ts`) that hydrates it with
`@flagship/browser`.

```console
$ pnpm install && pnpm --filter @flagship/react... --filter @flagship/node... build
$ FLAGSHIP_SDK_KEY=fss_... FLAGSHIP_CLIENT_KEY=fsc_... FLAGSHIP_FLAG=new-checkout node src/server.ts
[ssr] listening on http://127.0.0.1:3000 (ruleset v5, client bundle 238849 bytes)
```

- The server evaluates locally with a server key. For each page, `bootstrap({ key: user })`
  gives the client-side flags for that user; React renders with them and the page embeds
  them with `serializeBootstrap()`, next to the client key and the server's URL.
- The browser hydrates with the same values, so the markup matches, then follows live values
  over SSE. Only the component that reads the flag re-renders when it changes.
- `GET /?user=user-8` is the page, `GET /summary` renders it for 1,000 users and reports
  which got the new checkout, and `GET /client.js` is the browser bundle, built by rolldown
  at start-up.

The flag must be visible to client keys (`clientSide`). `e2e/react-ssr.spec.ts` opens the
page in Chromium and `../runtimes.sh` runs it in the demo. Set `FLAGSHIP_BROWSER_URL` when
the browser reaches flagship at another address than the server does.
