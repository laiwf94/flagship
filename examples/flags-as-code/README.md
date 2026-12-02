# Flags as code: a sample repository

A small shop service whose flags live in this directory instead of the console. Copy it as
the starting point for your own repository: `flags.yaml` is the source of truth, CI plans it
on every pull request and applies it on `main`, and the code reads flags through accessors
generated from the same file, so a flag the file doesn't declare fails the build.

| File                          | What it is                                                                |
| ----------------------------- | ------------------------------------------------------------------------- |
| `flags.yaml`                  | The flags this service owns, per environment                              |
| `src/flags.ts`                | Typed accessors written by `flagship codegen`; never edit it by hand      |
| `src/app.ts`                  | The service: reads `search-v2` and `checkout-theme` through the accessors |
| `ci.sh`                       | Everything CI runs, so you can run the same steps locally                 |
| `.github/workflows/flags.yml` | Plan on pull requests, apply on `main`, a daily drift check               |

## What CI does

```console
$ ./ci.sh pull-request   # accessors match flags.yaml, then the plan, then code references
$ ./ci.sh main           # the same, then applies exactly the plan it printed
$ ./ci.sh drift          # exit 3 when the server no longer matches flags.yaml
```

- **Pull requests.** `flagship codegen --check` fails the job when `src/flags.ts` is stale,
  before any credentials are used. `flagship plan --prune` prints what merging would change and
  marks anything changed in the console since the last apply as drift; the job writes the
  plan to its summary and uploads `plan.json`. Nothing on the server changes. `flagship scan`
  uploads where each flag key appears on the branch, for the flag page's Code tab. The scan
  counts calls to the generated accessors, so the Code tab lists the lines in `src/app.ts`
  and not the generated `src/flags.ts`; the compiler fails on those calls once a flag leaves
  the file.
- **`main`.** Plans again and runs `flagship apply --plan plan.json`, so what is applied is
  what the log shows. Every write carries the version the plan read: a console edit made in
  between stops the job instead of being overwritten. A protected environment gets a change
  request instead of a write, proposed once however often the job reruns.
- **Daily.** `flagship plan --check` fails the job when someone used the console on a
  managed flag (the kill switch stays available there for incidents). Apply the file to undo
  the edit, or change the file to keep it.

Removing a flag from `flags.yaml` archives it on the next apply (`--prune`); it is restored if
you add it back.

## Setting it up

1. In the flagship console, create two API tokens for your project (Settings, API tokens):
   a plan token with `flags:read`, `projects:read`, `change-requests:read` and
   `code-references:write`, and an apply token with those plus `flags:write` and
   `change-requests:write`.
2. In the repository's settings, add the variable `FLAGSHIP_SERVER` (the server origin) and
   the secrets `FLAGSHIP_PLAN_TOKEN` and `FLAGSHIP_APPLY_TOKEN`. Put the apply token in an
   environment called `flags` if you want a reviewer to approve each apply.
3. Change `project` and `source` at the top of `flags.yaml`, or start from your live flags
   with `flagship pull --out flags.yaml`, then `flagship codegen --file flags.yaml --out
src/flags.ts`.

Until the CLI is published as a package, `ci.sh install` builds it from the flagship
repository at `FLAGSHIP_REF`. Pull requests from forks get no secrets, so their plan job
stops after the accessor check.

## Trying it against the Docker stack

`examples/demo.sh` ends with this repository: it copies it into a temporary git repository,
creates both tokens and runs `ci.sh` the way the workflow does. A push to `main` applies the
file; a pull request that gives staff search v2 in production, switches production to the
compact checkout and adds a flag fails until the accessors are regenerated, then plans without
changing anything, and the plan token can't apply it; merging it reaches this app over SSE on
the second instance within moments; and a console kill switch makes the drift check fail
until the next apply.

```console
$ cd examples/flags-as-code
$ FLAGSHIP_SDK_KEY=fss_... FLAGSHIP_URL=http://localhost:8080 node src/app.ts
[shop] ready (ruleset v12): staff-1: search v2, compact checkout; customer-1: search v1, compact checkout
```
