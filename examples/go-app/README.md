# Go service example

Follows one flag for 1,000 users with the Go SDK in `sdk/go`: it waits for the ruleset,
evaluates locally, holds a stream and prints which users are on after every change, with the
ruleset version and checksum it verified.

```console
$ FLAGSHIP_SDK_KEY=fss_... FLAGSHIP_URL=http://localhost:8080 go run . new-checkout
[go] status ready
[go] ready: new-checkout is on for 0/1000 users, digest e3b0c44298fc1c14 (ruleset v4, checksum 8d5a…)
[go] change: new-checkout is on for 260/1000 users, digest 79235e2d01fa12f5 (ruleset v5, checksum f1e5…)
```

The digest is the first 16 hex characters of SHA-256 over the keys of the users who are on,
joined with commas, so it can be compared with `examples/edge` and `examples/react-ssr`.
`go.mod` points the SDK at this repository's copy; in your own module, require
`github.com/laiwf94/flagship/sdk/go` instead. `../runtimes.sh` runs it in the demo.
