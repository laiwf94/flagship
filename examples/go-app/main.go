// A Go service that follows one flag for 1,000 users with the Go SDK: it
// evaluates locally, streams changes from the server and reprints after each
// one, with the ruleset version and checksum it verified. The digest names
// exactly which users are on, so other SDKs can be compared with it.
//
//	FLAGSHIP_SDK_KEY=fss_... FLAGSHIP_URL=http://localhost:8080 go run . new-checkout
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	flagship "github.com/laiwf94/flagship/sdk/go"
)

const users = 1000

// report counts the users the flag is on for and digests their keys in order:
// the first 16 hex characters of SHA-256 over the keys joined with commas.
func report(c *flagship.Client, flag string) (on int, digest string) {
	keys := make([]string, 0, users)
	for i := 0; i < users; i++ {
		key := fmt.Sprintf("user-%d", i)
		if c.BoolVariation(flag, flagship.Context{"key": key}, false) {
			keys = append(keys, key)
		}
	}
	sum := sha256.Sum256([]byte(strings.Join(keys, ",")))
	return len(keys), hex.EncodeToString(sum[:])[:16]
}

func show(c *flagship.Client, flag, reason string) {
	on, digest := report(c, flag)
	fmt.Printf("[go] %s: %s is on for %d/%d users, digest %s (ruleset v%d, checksum %s)\n",
		reason, flag, on, users, digest, c.Version(), c.Checksum())
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: go-app FLAG")
		os.Exit(2)
	}
	flag := os.Args[1]
	baseURL := os.Getenv("FLAGSHIP_URL")
	if baseURL == "" {
		baseURL = "http://localhost:8080"
	}
	client, err := flagship.NewClient(flagship.Config{
		SDKKey:  os.Getenv("FLAGSHIP_SDK_KEY"),
		BaseURL: baseURL,
		// Reconnect quickly in a demo; production can keep the defaults.
		ReconnectMax: 2 * time.Second,
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "[go]", err)
		os.Exit(1)
	}
	client.OnStatus(func(s flagship.Status) { fmt.Printf("[go] status %s\n", s) })
	client.OnError(func(err error) { fmt.Printf("[go] error %v\n", err) })

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	ready := client.WaitForReady(ctx)
	cancel()
	if !ready {
		fmt.Fprintln(os.Stderr, "[go] no ruleset within 30s")
		os.Exit(1)
	}
	show(client, flag, "ready")
	client.OnChange(func(e flagship.ChangeEvent) {
		if slices.Contains(e.Flags, flag) {
			show(client, flag, "change")
		}
	})

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	ctx, cancel = context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	client.Close(ctx)
}
