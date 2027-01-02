package flagship

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	mrand "math/rand/v2"
	"net/http"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The Go server SDK's client: it holds the environment's ruleset in memory,
// keeps it current over GET /sdk/v1/stream (resuming with Last-Event-ID) or,
// while the stream is down or turned off, by polling GET /sdk/v1/ruleset
// with ETags, checks every snapshot and patch against the server's checksum,
// evaluates locally, and reports exposures and conversions in bounded
// batches. The behaviour follows @flagship/node; docs/DESIGN.md has the
// details.

// SDKVersion is this SDK's version, sent in its user agent and heartbeats.
const SDKVersion = "0.1.0"

const userAgent = "flagship-go/" + SDKVersion

// The shortest and longest heartbeat interval the client keeps, whatever
// the server asks.
const (
	minHeartbeatInterval = 10 * time.Second
	maxHeartbeatInterval = time.Hour
)

// ErrorProviderNotReady and ErrorTypeMismatch are the client's own error
// codes: no ruleset has loaded yet, or the flag's value is not of the type
// the caller asked for.
const (
	ErrorProviderNotReady ErrorCode = "PROVIDER_NOT_READY"
	ErrorTypeMismatch     ErrorCode = "TYPE_MISMATCH"
)

// Status is how current the client's ruleset is.
type Status string

const (
	// StatusInitializing: no ruleset yet; every call returns the caller's fallback.
	StatusInitializing Status = "initializing"
	// StatusReady: there is a ruleset and the stream is up or the last poll succeeded.
	StatusReady Status = "ready"
	// StatusStale: there is a ruleset but the server cannot be reached; it stays in use.
	StatusStale Status = "stale"
	// StatusClosed: Close was called.
	StatusClosed Status = "closed"
)

// Logger takes the client's warnings and errors as a message and key-value
// pairs. A *slog.Logger is one.
type Logger interface {
	Warn(msg string, args ...any)
	Error(msg string, args ...any)
}

type silentLogger struct{}

func (silentLogger) Warn(string, ...any)  {}
func (silentLogger) Error(string, ...any) {}

// Config configures a Client. Zero values take the defaults in brackets.
type Config struct {
	// SDKKey is a server key (fss_...) for the environment to evaluate.
	SDKKey string
	// BaseURL is where the flagship server is, e.g. https://flags.example.com.
	BaseURL string
	// HTTPClient makes every request [a client without a timeout; the
	// stream is long-lived and requests carry their own deadlines].
	HTTPClient *http.Client
	// DisableStreaming polls every PollInterval instead of holding a stream.
	DisableStreaming bool
	// PollInterval is how often to poll while streaming is off or the stream is down [30 s].
	PollInterval time.Duration
	// RequestTimeout bounds polls and event requests [10 s].
	RequestTimeout time.Duration
	// StreamIdleTimeout reopens a stream silent this long; the server pings every 15 s [60 s].
	StreamIdleTimeout time.Duration
	// ReconnectInitial and ReconnectMax are the first and largest delays
	// between stream reconnects, jittered [1 s, 30 s].
	ReconnectInitial time.Duration
	ReconnectMax     time.Duration
	// MaxStreamBatch is how many stream events that arrive together are
	// applied as one ruleset swap and one change notification [256].
	MaxStreamBatch int
	// MaxMessageBytes is the largest stream line or ruleset accepted [64 MiB].
	MaxMessageBytes int
	// DisableExposures stops reporting which variants were served.
	// Conversions from Track are sent either way.
	DisableExposures bool
	// FlushInterval is how often events are sent [10 s].
	FlushInterval time.Duration
	// MaxExposureKeys is how many distinct flag and variant pairs are
	// counted between flushes before new ones are dropped [10,000].
	MaxExposureKeys int
	// MaxEvents is how many first exposures and conversions are held
	// between flushes before new ones are dropped [10,000].
	MaxEvents int
	// MaxSeenContexts is how many flag and context pairs are remembered as
	// already reported; the oldest are forgotten first [10,000].
	MaxSeenContexts int
	// DisableHeartbeats stops reporting this instance to the server. A
	// heartbeat says which SDK and Go version run, whether the stream is up
	// and the ruleset version in use, so the admin can show connected,
	// stale and outdated instances. It carries no contexts.
	DisableHeartbeats bool
	// HeartbeatInterval is how often heartbeats are sent until the server
	// answers with an interval of its own [60 s].
	HeartbeatInterval time.Duration
	// DisableContextCatalog stops reporting the context kinds and attributes
	// this app evaluates. The report, sent with the events flush and holding
	// only what the server has not been told, gives each attribute's types
	// and a few sample values so the admin's rule builder can offer them.
	// Private attributes are reported by name and type only.
	DisableContextCatalog bool
	// PrivateAttributes are attribute names whose values never leave the
	// app, in every kind, on top of each context's own "privateAttributes"
	// list. "key" is never private.
	PrivateAttributes []string
	// AllAttributesPrivate makes every attribute but "key" private: the
	// catalog gets names and types only.
	AllAttributesPrivate bool
	// SegmentFileWait is how long a new ruleset waits for the large segment
	// membership files it names before it goes into use without the ones
	// still missing, which include nobody until they arrive [10 s].
	SegmentFileWait time.Duration
	// Logger receives warnings and errors [discarded].
	Logger Logger

	// now is the clock, for tests.
	now func() time.Time
}

func (c *Config) defaults() {
	setDuration := func(d *time.Duration, v time.Duration) {
		if *d <= 0 {
			*d = v
		}
	}
	setInt := func(n *int, v int) {
		if *n <= 0 {
			*n = v
		}
	}
	setDuration(&c.PollInterval, 30*time.Second)
	setDuration(&c.RequestTimeout, 10*time.Second)
	setDuration(&c.StreamIdleTimeout, 60*time.Second)
	setDuration(&c.ReconnectInitial, time.Second)
	setDuration(&c.ReconnectMax, 30*time.Second)
	setDuration(&c.FlushInterval, 10*time.Second)
	setDuration(&c.HeartbeatInterval, time.Minute)
	setDuration(&c.SegmentFileWait, 10*time.Second)
	setInt(&c.MaxStreamBatch, 256)
	setInt(&c.MaxMessageBytes, 64<<20)
	setInt(&c.MaxExposureKeys, 10_000)
	setInt(&c.MaxEvents, 10_000)
	setInt(&c.MaxSeenContexts, 10_000)
	if c.HTTPClient == nil {
		c.HTTPClient = &http.Client{}
	}
	if c.Logger == nil {
		c.Logger = silentLogger{}
	}
	if c.now == nil {
		c.now = time.Now
	}
	if c.ReconnectMax < c.ReconnectInitial {
		c.ReconnectMax = c.ReconnectInitial
	}
}

// AuthError says the server refused the SDK key. The client stops syncing.
type AuthError struct{ Status int }

func (e *AuthError) Error() string {
	return fmt.Sprintf("the server refused the SDK key (%d)", e.Status)
}

// ChecksumError says a snapshot or patch did not match the checksum the
// server sent with it, or a patch was invalid. The client keeps its last
// verified ruleset and fetches the whole ruleset again.
type ChecksumError struct{ Reason string }

func (e *ChecksumError) Error() string { return e.Reason }

// SegmentFileError says a membership file a segment names could not be
// fetched, did not match its hash or could not be parsed, or that a ruleset
// went into use without files it names. The client keeps trying for as long
// as a ruleset names the file.
type SegmentFileError struct{ Reason string }

func (e *SegmentFileError) Error() string { return e.Reason }

// maxSegmentFileBytes is the largest membership file there can be: a header
// and a million 8-byte hashes.
const maxSegmentFileBytes = bigSegmentHeaderBytes + bigSegmentMaxKeys*8

// ChangeEvent lists the flags and segments a batch of changes touched.
type ChangeEvent struct {
	Version  int64
	Flags    []string
	Segments []string
}

// Detail is the full result of a variation call. On error Value is the
// caller's fallback and ErrorCode says why.
type Detail struct {
	Value     any
	Variant   string
	Reason    Reason
	RuleID    string
	ErrorCode ErrorCode
}

// snapshot is what evaluations read: an immutable ruleset.
type snapshot struct {
	rs *Ruleset
}

// Client evaluates flags locally against a ruleset it keeps current. It is
// safe for concurrent use. Make one per process with NewClient and Close it
// on shutdown.
type Client struct {
	cfg  Config
	base string

	// snap is the ruleset in use, which every evaluation reads.
	snap atomic.Pointer[snapshot]
	// latestChecksum is the checksum of the newest verified ruleset.
	latestChecksum atomic.Pointer[string]
	readyCh        chan struct{}
	readyOnce      sync.Once
	resyncs        atomic.Int64
	deltas         atomic.Int64

	instanceID string
	startedAt  int64
	heartbeats atomic.Int64
	// streaming mirrors streamUp for the heartbeat goroutine.
	streaming atomic.Bool

	mu        sync.Mutex // guards status and the listeners
	status    Status
	listeners struct {
		next   int
		change map[int]func(ChangeEvent)
		status map[int]func(Status)
		err    map[int]func(error)
	}

	// The newest verified ruleset and the membership files, guarded by
	// pubMu. latest is what patches and deltas apply to; it goes into use
	// once every file it names is held or has been waited for. Only the
	// sync goroutine installs a new latest; a file that arrives may replace
	// it with a copy whose segments hold the file.
	pubMu           sync.Mutex
	latest          *Ruleset
	pendingFlags    map[string]struct{} // what latest changes since the ruleset in use
	pendingSegments map[string]struct{}
	files           map[string]*bigSegment // parsed files by SHA-256
	fetching        map[string]bool        // files being fetched or waiting for a retry
	overdue         map[string]bool        // files waited for long enough
	fileWait        *time.Timer
	fileWaitGen     int
	filesClosed     bool
	filesWG         sync.WaitGroup
	segmentFiles    atomic.Int64

	// Sync state, owned by the sync goroutine.
	digest           *rulesetDigest
	lastEventID      string
	hasLastEventID   bool
	etag             string
	checksumFailures int
	streamUp         bool
	pollOK           bool

	evMu         sync.Mutex // guards events, seen, retryAt and sendFailures
	events       *eventBuffer
	seen         *seenSet
	retryAt      time.Time
	sendFailures int
	flushMu      sync.Mutex // one flush at a time

	// The context catalog, nil when off or after the server answered 404.
	// catalogFull lets evaluations skip the lock once this round has read
	// all the contexts it reads.
	catalogMu       sync.Mutex // guards the fields below
	catalog         *contextCatalog
	catalogFull     atomic.Bool
	catalogRetryAt  time.Time
	catalogResentAt time.Time
	catalogDisabled atomic.Bool

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// NewClient validates cfg and starts syncing in the background. Use
// WaitForReady to wait for the first ruleset; until it arrives every
// variation returns the caller's fallback with ErrorProviderNotReady.
func NewClient(cfg Config) (*Client, error) {
	if !strings.HasPrefix(cfg.SDKKey, "fss_") {
		return nil, errors.New("SDKKey must be a server key (fss_...); browsers use @flagship/browser")
	}
	if !strings.HasPrefix(cfg.BaseURL, "http://") && !strings.HasPrefix(cfg.BaseURL, "https://") {
		return nil, errors.New("BaseURL must be an http(s) URL")
	}
	cfg.defaults()
	ctx, cancel := context.WithCancel(context.Background())
	c := &Client{
		cfg:     cfg,
		base:    strings.TrimRight(cfg.BaseURL, "/"),
		readyCh: make(chan struct{}),
		status:  StatusInitializing,
		events:  newEventBuffer(cfg.MaxExposureKeys, cfg.MaxEvents, cfg.now().UnixMilli()),
		seen:    newSeenSet(cfg.MaxSeenContexts),
		ctx:     ctx,
		cancel:  cancel,

		files:    map[string]*bigSegment{},
		fetching: map[string]bool{},
		overdue:  map[string]bool{},

		instanceID: newInstanceID(),
		startedAt:  cfg.now().UnixMilli(),
	}
	if !cfg.DisableContextCatalog {
		c.catalog = newContextCatalog(cfg.PrivateAttributes, cfg.AllAttributesPrivate, 100)
		c.catalogResentAt = cfg.now()
	} else {
		c.catalogDisabled.Store(true)
	}
	c.listeners.change = map[int]func(ChangeEvent){}
	c.listeners.status = map[int]func(Status){}
	c.listeners.err = map[int]func(error){}
	c.wg.Add(2)
	go func() {
		defer c.wg.Done()
		if cfg.DisableStreaming {
			c.pollLoop()
		} else {
			c.streamLoop()
		}
	}()
	go func() {
		defer c.wg.Done()
		c.flushLoop()
	}()
	if !cfg.DisableHeartbeats {
		c.wg.Add(1)
		go func() {
			defer c.wg.Done()
			c.heartbeatLoop()
		}()
	}
	return c, nil
}

// WaitForReady blocks until the first ruleset has loaded (true) or ctx ends
// or the client closes first (false).
func (c *Client) WaitForReady(ctx context.Context) bool {
	select {
	case <-c.readyCh:
		return true
	case <-ctx.Done():
	case <-c.ctx.Done():
	}
	select {
	case <-c.readyCh:
		return true
	default:
		return false
	}
}

// Status says how current the ruleset is.
func (c *Client) Status() Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.status
}

// Ruleset is the ruleset in use, or nil before one has loaded. Treat it as
// read-only: evaluations on other goroutines share it.
func (c *Client) Ruleset() *Ruleset {
	if s := c.snap.Load(); s != nil {
		return s.rs
	}
	return nil
}

// Version is the version of the ruleset in use, or -1 before one has loaded.
func (c *Client) Version() int64 {
	if s := c.snap.Load(); s != nil {
		return s.rs.Version
	}
	return -1
}

// Checksum is the checksum of the newest verified ruleset, or "" before
// one has arrived. It is the ruleset in use's unless a newer one is waiting
// for the membership files it names.
func (c *Client) Checksum() string {
	if s := c.latestChecksum.Load(); s != nil {
		return *s
	}
	return ""
}

// SegmentFiles counts the membership files fetched, checked and attached.
func (c *Client) SegmentFiles() int64 {
	return c.segmentFiles.Load()
}

// Resyncs counts full refetches forced by a checksum mismatch or an invalid patch.
func (c *Client) Resyncs() int64 {
	return c.resyncs.Load()
}

// Deltas counts polls answered with only what changed since the version in
// use rather than the whole ruleset.
func (c *Client) Deltas() int64 {
	return c.deltas.Load()
}

// Dropped counts exposures and events (first exposures and conversions)
// dropped because a buffer was full.
func (c *Client) Dropped() (exposures, events int64) {
	c.evMu.Lock()
	defer c.evMu.Unlock()
	return c.events.droppedExposures, c.events.droppedEvents
}

// OnChange calls fn after each batch of changes goes into use, with the
// flags and segments it touched, and when a membership file that a segment
// in use was served without arrives. It returns a function that
// unsubscribes. Listeners run on the client's goroutines (the sync
// goroutine, or one fetching a membership file): keep them short and don't
// call Close from one.
func (c *Client) OnChange(fn func(ChangeEvent)) func() {
	return subscribe(c, c.listeners.change, fn)
}

// OnStatus calls fn whenever the status changes.
func (c *Client) OnStatus(fn func(Status)) func() {
	return subscribe(c, c.listeners.status, fn)
}

// OnError calls fn with each error the client recovers from: an invalid
// ruleset, a *ChecksumError, a *SegmentFileError or an *AuthError.
func (c *Client) OnError(fn func(error)) func() {
	return subscribe(c, c.listeners.err, fn)
}

func subscribe[T any](c *Client, set map[int]func(T), fn func(T)) func() {
	c.mu.Lock()
	defer c.mu.Unlock()
	id := c.listeners.next
	c.listeners.next++
	set[id] = fn
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		delete(set, id)
	}
}

func emit[T any](c *Client, set map[int]func(T), v T) {
	c.mu.Lock()
	ids := make([]int, 0, len(set))
	for id := range set {
		ids = append(ids, id)
	}
	sort.Ints(ids)
	fns := make([]func(T), len(ids))
	for i, id := range ids {
		fns[i] = set[id]
	}
	c.mu.Unlock()
	for _, fn := range fns {
		func() {
			defer func() {
				if r := recover(); r != nil {
					c.cfg.Logger.Error("a listener panicked", "panic", fmt.Sprint(r))
				}
			}()
			fn(v)
		}()
	}
}

func (c *Client) fail(err error) {
	c.cfg.Logger.Error(err.Error())
	emit(c, c.listeners.err, err)
}

func (c *Client) setStatus(next Status) {
	c.mu.Lock()
	if c.status == next || c.status == StatusClosed {
		c.mu.Unlock()
		return
	}
	c.status = next
	c.mu.Unlock()
	emit(c, c.listeners.status, next)
}

func (c *Client) refreshStatus() {
	if c.snap.Load() == nil {
		return
	}
	if c.streamUp || c.pollOK {
		c.setStatus(StatusReady)
	} else {
		c.setStatus(StatusStale)
	}
}

func (c *Client) newRequest(ctx context.Context, method, path string, body []byte) (*http.Request, error) {
	var r io.Reader
	if body != nil {
		r = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, r)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.cfg.SDKKey)
	req.Header.Set("User-Agent", userAgent)
	return req, nil
}

// sleep waits d or until the client closes; false means it closed.
func (c *Client) sleep(d time.Duration) bool {
	if d <= 0 {
		return c.ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-c.ctx.Done():
		return false
	}
}

// retryAfter reads a Retry-After header given in seconds.
func retryAfter(h http.Header) time.Duration {
	n, err := strconv.Atoi(strings.TrimSpace(h.Get("Retry-After")))
	if err != nil || n <= 0 {
		return 0
	}
	return time.Duration(min(n, 3600)) * time.Second
}

// --- Taking rulesets and patches ---

// acceptRuleset verifies and takes a whole decoded ruleset. It returns the
// new ruleset, or nil (keeping the old one) when it is invalid or does not
// match its checksum; changed lists what differs from the digest before.
func (c *Client) acceptRuleset(v any, source string) (rs *Ruleset, flags, segments []string) {
	next, err := rulesetFromValue(v)
	if err != nil {
		var ve *ValidationError
		issues := err.Error()
		if errors.As(err, &ve) && len(ve.Issues) > 5 {
			issues = (&ValidationError{ve.Issues[:5]}).Error()
		}
		c.cfg.Logger.Error("ignored an invalid ruleset", "source", source, "issues", issues)
		emit(c, c.listeners.err, error(fmt.Errorf("invalid ruleset from %s", source)))
		return nil, nil, nil
	}
	digest, ok := digestOf(v.(*jsObject))
	if !ok {
		c.resync("the ruleset from " + source + " has no JSON form")
		return nil, nil, nil
	}
	if next.Checksum != "" && digest.checksum() != next.Checksum {
		c.resync("the ruleset from "+source+" does not match its checksum",
			"expected", next.Checksum, "actual", digest.checksum())
		return nil, nil, nil
	}
	if c.digest != nil {
		flags, segments = changedEntries(c.digest, digest)
	}
	c.digest = digest
	c.checksumFailures = 0
	return next, flags, segments
}

// changedEntries lists the keys whose digest differs between two rulesets.
func changedEntries(before, after *rulesetDigest) (flags, segments []string) {
	add := func(id entryID) {
		if id.kind == "flag" {
			flags = append(flags, id.key)
		} else {
			segments = append(segments, id.key)
		}
	}
	for id, d := range after.entries {
		if old, ok := before.entries[id]; !ok || old != d {
			add(id)
		}
	}
	for id := range before.entries {
		if _, ok := after.entries[id]; !ok {
			add(id)
		}
	}
	sort.Strings(flags)
	sort.Strings(segments)
	return flags, segments
}

// resync forgets what the stream and the ETag say we have, so the next
// connection or poll fetches the whole ruleset. The last verified ruleset
// stays in use until a verified one replaces it.
func (c *Client) resync(reason string, kv ...any) {
	c.resyncs.Add(1)
	c.checksumFailures++
	c.hasLastEventID = false
	c.lastEventID = ""
	c.etag = ""
	c.cfg.Logger.Error(reason+"; fetching the whole ruleset again", kv...)
	emit(c, c.listeners.err, error(&ChecksumError{Reason: reason}))
}

// install takes a newly verified ruleset: patches and deltas apply to it
// from now on, and it goes into use as soon as the membership files it
// names are held (see publishLocked). flags and segments are what it
// changes from the ruleset installed before it.
func (c *Client) install(rs *Ruleset, flags, segments []string) {
	sum := c.digest.checksum()
	c.latestChecksum.Store(&sum)
	c.pubMu.Lock()
	c.latest = rs
	addKeys(&c.pendingFlags, flags)
	addKeys(&c.pendingSegments, segments)
	after := c.publishLocked()
	c.pubMu.Unlock()
	after()
}

func addKeys(set *map[string]struct{}, keys []string) {
	if len(keys) == 0 {
		return
	}
	if *set == nil {
		*set = map[string]struct{}{}
	}
	for _, k := range keys {
		(*set)[k] = struct{}{}
	}
}

// latestRuleset is the ruleset the next batch of changes applies to.
func (c *Client) latestRuleset() *Ruleset {
	c.pubMu.Lock()
	defer c.pubMu.Unlock()
	return c.latest
}

func noop() {}

// publishLocked puts latest into use once every membership file it names is
// held, or has been waited for for SegmentFileWait, fetching the ones
// missing. Held files are attached to copies of its segments first, so the
// swap never shows a segment without its members. It returns what to
// notify, to be called once pubMu is released.
func (c *Client) publishLocked() func() {
	cur := c.snap.Load()
	if c.latest == nil || c.filesClosed || (cur != nil && cur.rs == c.latest) {
		return noop
	}
	waiting := false
	for h := range namedFiles(c.latest) {
		if c.files[h] != nil {
			continue
		}
		c.fetchFileLocked(h)
		if !c.overdue[h] {
			waiting = true
		}
	}
	if waiting {
		if c.fileWait == nil {
			c.fileWaitGen++
			gen := c.fileWaitGen
			c.fileWait = time.AfterFunc(c.cfg.SegmentFileWait, func() { c.fileWaitExpired(gen) })
		}
		return noop
	}
	c.stopFileWaitLocked()
	next := c.withFilesLocked(c.latest)
	c.latest = next
	flags, segments := sortedKeys(c.pendingFlags), sortedKeys(c.pendingSegments)
	c.pendingFlags, c.pendingSegments = nil, nil
	c.snap.Store(&snapshot{rs: next})
	c.dropUnnamedLocked()
	if cur == nil {
		// Only a verified ruleset from a working stream or a successful poll
		// gets here. Say so before WaitForReady returns, so that Status
		// agrees with it; the poll or stream loop refreshes it afterwards.
		return func() {
			c.setStatus(StatusReady)
			c.readyOnce.Do(func() { close(c.readyCh) })
		}
	}
	if len(flags) == 0 && len(segments) == 0 {
		return noop
	}
	ev := ChangeEvent{Version: next.Version, Flags: flags, Segments: segments}
	return func() { emit(c, c.listeners.change, ev) }
}

func (c *Client) stopFileWaitLocked() {
	if c.fileWait != nil {
		c.fileWait.Stop()
		c.fileWait = nil
		c.fileWaitGen++
	}
}

// fileWaitExpired puts the waiting ruleset into use without the files still
// missing; rulesets that name them no longer wait for them.
func (c *Client) fileWaitExpired(gen int) {
	c.pubMu.Lock()
	if gen != c.fileWaitGen || c.filesClosed {
		c.pubMu.Unlock()
		return
	}
	c.fileWait = nil
	var missing []string
	for h := range namedFiles(c.latest) {
		if c.files[h] == nil {
			c.overdue[h] = true
			missing = append(missing, shortHash(h))
		}
	}
	after := c.publishLocked()
	c.pubMu.Unlock()
	if len(missing) > 0 {
		sort.Strings(missing)
		msg := fmt.Sprintf("using a ruleset without %d membership file(s) it names; they are attached when they arrive", len(missing))
		c.cfg.Logger.Error(msg, "files", strings.Join(missing, ","))
		emit(c, c.listeners.err, error(&SegmentFileError{Reason: msg}))
	}
	after()
}

// namedFiles is the set of membership files a ruleset names.
func namedFiles(rs *Ruleset) map[string]struct{} {
	out := map[string]struct{}{}
	if rs == nil {
		return out
	}
	for _, s := range rs.Segments {
		if s != nil && s.MemberFile != "" {
			out[s.MemberFile] = struct{}{}
		}
	}
	return out
}

func shortHash(h string) string {
	if len(h) > 12 {
		return h[:12]
	}
	return h
}

// namedLocked says whether the ruleset in use or latest names file h.
func (c *Client) namedLocked(h string) bool {
	if _, ok := namedFiles(c.latest)[h]; ok {
		return true
	}
	if cur := c.snap.Load(); cur != nil {
		_, ok := namedFiles(cur.rs)[h]
		return ok
	}
	return false
}

// withFilesLocked returns rs, or a copy of it whose segments that name a
// held file and lack it hold it. Segments are copied rather than changed,
// because evaluations and the sync goroutine may be reading them.
func (c *Client) withFilesLocked(rs *Ruleset) *Ruleset {
	var segments map[string]*Segment
	for k, s := range rs.Segments {
		if s == nil || s.MemberFile == "" || s.file != nil {
			continue
		}
		f := c.files[s.MemberFile]
		if f == nil {
			continue
		}
		if segments == nil {
			segments = make(map[string]*Segment, len(rs.Segments))
			for k2, s2 := range rs.Segments {
				segments[k2] = s2
			}
		}
		copied := *s
		copied.attachMemberFile(f)
		segments[k] = &copied
	}
	if segments == nil {
		return rs
	}
	next := *rs
	next.Segments = segments
	return &next
}

// dropUnnamedLocked forgets files neither the ruleset in use nor latest names.
func (c *Client) dropUnnamedLocked() {
	named := namedFiles(c.latest)
	if cur := c.snap.Load(); cur != nil {
		for h := range namedFiles(cur.rs) {
			named[h] = struct{}{}
		}
	}
	for h := range c.files {
		if _, ok := named[h]; !ok {
			delete(c.files, h)
		}
	}
	for h := range c.overdue {
		if _, ok := named[h]; !ok {
			delete(c.overdue, h)
		}
	}
}

// fetchFileLocked starts fetching a membership file unless it is held or on
// its way.
func (c *Client) fetchFileLocked(h string) {
	if c.filesClosed || c.files[h] != nil || c.fetching[h] {
		return
	}
	c.fetching[h] = true
	c.filesWG.Add(1)
	go c.fetchFile(h)
}

// fetchFile fetches, checks and parses a membership file, retrying with the
// reconnect backoff for as long as a ruleset names it.
func (c *Client) fetchFile(h string) {
	defer c.filesWG.Done()
	done := func() {
		c.pubMu.Lock()
		delete(c.fetching, h)
		c.pubMu.Unlock()
	}
	for attempt := 0; ; attempt++ {
		file, err := c.downloadFile(h)
		if c.ctx.Err() != nil {
			done()
			return
		}
		c.pubMu.Lock()
		if c.filesClosed || !c.namedLocked(h) {
			delete(c.fetching, h)
			c.pubMu.Unlock()
			return
		}
		if err == nil {
			delete(c.fetching, h)
			c.files[h] = file
			delete(c.overdue, h)
			c.segmentFiles.Add(1)
			after := c.fileArrivedLocked(h)
			c.pubMu.Unlock()
			after()
			return
		}
		c.pubMu.Unlock()
		c.cfg.Logger.Warn("could not fetch a membership file", "file", shortHash(h), "error", err.Error())
		emit(c, c.listeners.err, err)
		delay := c.cfg.ReconnectInitial << min(attempt, 20)
		if delay > c.cfg.ReconnectMax || delay <= 0 {
			delay = c.cfg.ReconnectMax
		}
		if !c.sleep(time.Duration(float64(delay) * (0.5 + mrand.Float64()/2))) {
			done()
			return
		}
	}
}

// downloadFile makes one request for a membership file and checks it.
func (c *Client) downloadFile(h string) (*bigSegment, error) {
	ctx, cancel := context.WithTimeout(c.ctx, c.cfg.RequestTimeout)
	defer cancel()
	req, err := c.newRequest(ctx, http.MethodGet, "/sdk/v1/segment-files/"+h, nil)
	if err != nil {
		return nil, err
	}
	res, err := c.cfg.HTTPClient.Do(req)
	if err != nil {
		return nil, &SegmentFileError{Reason: fmt.Sprintf("membership file %s: %v", shortHash(h), err)}
	}
	defer res.Body.Close()
	fail := func(format string, args ...any) (*bigSegment, error) {
		return nil, &SegmentFileError{Reason: fmt.Sprintf("membership file "+shortHash(h)+" "+format, args...)}
	}
	if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden {
		return nil, &AuthError{Status: res.StatusCode}
	}
	if res.StatusCode != http.StatusOK {
		return fail("answered %d", res.StatusCode)
	}
	if res.ContentLength > maxSegmentFileBytes {
		return fail("is too large")
	}
	var buf bytes.Buffer
	if res.ContentLength > 0 {
		buf.Grow(int(res.ContentLength))
	}
	if _, err := buf.ReadFrom(io.LimitReader(res.Body, maxSegmentFileBytes+1)); err != nil {
		return fail("could not be read: %v", err)
	}
	data := buf.Bytes()
	if len(data) > maxSegmentFileBytes {
		return fail("is too large")
	}
	if sum := sha256.Sum256(data); hex.EncodeToString(sum[:]) != h {
		return fail("does not match its hash")
	}
	file, err := parseBigSegment(data)
	if err != nil {
		return fail("is invalid: %v", err)
	}
	return file, nil
}

// fileArrivedLocked attaches an arrived file to the segments in use that
// were served without it, with a change event for them, and lets the
// waiting ruleset go into use if it was waiting for it.
func (c *Client) fileArrivedLocked(h string) func() {
	notify := noop
	if cur := c.snap.Load(); cur != nil {
		var keys []string
		for k, s := range cur.rs.Segments {
			if s != nil && s.MemberFile == h && s.file == nil {
				keys = append(keys, k)
			}
		}
		if len(keys) > 0 {
			sort.Strings(keys)
			next := c.withFilesLocked(cur.rs)
			if c.latest == cur.rs {
				c.latest = next
			}
			c.snap.Store(&snapshot{rs: next})
			ev := ChangeEvent{Version: next.Version, Segments: keys}
			notify = func() { emit(c, c.listeners.change, ev) }
		}
	}
	after := c.publishLocked()
	return func() {
		notify()
		after()
	}
}

// batch applies stream events to a private copy of the ruleset, so a burst
// of changes is one swap and one change notification.
type batch struct {
	c        *Client
	rs       *Ruleset // the working ruleset
	owned    bool     // rs is a copy no evaluation can see yet
	dirty    bool
	flags    map[string]struct{}
	segments map[string]struct{}
}

func (b *batch) touch(kind, key string) {
	set := &b.flags
	if kind == "segment" {
		set = &b.segments
	}
	if *set == nil {
		*set = map[string]struct{}{}
	}
	(*set)[key] = struct{}{}
}

// own makes the working ruleset a private copy before a patch changes it.
func (b *batch) own() {
	if b.owned {
		return
	}
	cur := b.rs
	next := &Ruleset{
		Environment:  cur.Environment,
		Version:      cur.Version,
		Checksum:     cur.Checksum,
		Flags:        make(map[string]*Flag, len(cur.Flags)+1),
		Segments:     make(map[string]*Segment, len(cur.Segments)+1),
		flagOrder:    append([]string(nil), cur.flagOrder...),
		segmentOrder: append([]string(nil), cur.segmentOrder...),
	}
	for k, f := range cur.Flags {
		next.Flags[k] = f
	}
	for k, s := range cur.Segments {
		next.Segments[k] = s
	}
	b.rs = next
	b.owned = true
}

// put takes a snapshot; false when it was refused.
func (b *batch) put(v any) bool {
	rs, flags, segments := b.c.acceptRuleset(v, "stream")
	if rs == nil {
		return false
	}
	b.rs = rs
	b.owned = true
	b.dirty = true
	for _, k := range flags {
		b.touch("flag", k)
	}
	for _, k := range segments {
		b.touch("segment", k)
	}
	return true
}

// patch applies one flag or segment change. It returns false when the
// change forced a resync, so the stream must be reopened.
func (b *batch) patch(msg *jsObject, version int64) bool {
	c := b.c
	key, isStr := msg.vals["key"].(string)
	kind, _ := msg.vals["kind"].(string)
	if b.rs == nil || c.digest == nil || !isStr || (kind != "flag" && kind != "segment") {
		return true
	}
	value := msg.vals["value"]
	id := entryID{kind, key}
	var after *digest256
	var flag *Flag
	var segment *Segment
	if value != nil {
		var err error
		if kind == "flag" {
			flag, err = flagFromValue(value)
		} else {
			segment, err = segmentFromValue(value)
		}
		var d digest256
		ok := err == nil
		if ok {
			d, ok = entryDigest(kind, key, value)
		}
		if !ok {
			c.resync("ignored an invalid "+kind+" patch", "key", key, "version", version)
			return false
		}
		after = &d
	}
	sum := c.digest.prepare(id, after)
	expected, hasChecksum := msg.vals["checksum"].(string)
	if hasChecksum && expected != sum.hex() {
		c.resync("a patch does not match its checksum",
			"key", key, "version", version, "expected", expected, "actual", sum.hex())
		return false
	}
	b.own()
	b.set(kind, key, flag, segment)
	rs := b.rs
	rs.Version = version
	rs.Checksum = ""
	if hasChecksum {
		rs.Checksum = expected
	}
	c.digest.apply(id, after, sum)
	// The ETag names the snapshot before this patch.
	c.etag = ""
	b.dirty = true
	b.touch(kind, key)
	return true
}

// set replaces one entry of the working ruleset, or removes it when flag
// (for a flag) or segment (for a segment) is nil. The batch must own it.
func (b *batch) set(kind, key string, flag *Flag, segment *Segment) {
	rs := b.rs
	if kind == "flag" {
		_, had := rs.Flags[key]
		if flag == nil {
			delete(rs.Flags, key)
			rs.flagOrder = without(rs.flagOrder, key, had)
		} else {
			rs.Flags[key] = flag
			if !had {
				rs.flagOrder = withKey(rs.flagOrder, key)
			}
		}
	} else {
		_, had := rs.Segments[key]
		if segment == nil {
			delete(rs.Segments, key)
			rs.segmentOrder = without(rs.segmentOrder, key, had)
		} else {
			rs.Segments[key] = segment
			if !had {
				rs.segmentOrder = withKey(rs.segmentOrder, key)
			}
		}
	}
}

func without(order []string, key string, had bool) []string {
	if !had {
		return order
	}
	for i, k := range order {
		if k == key {
			return append(order[:i], order[i+1:]...)
		}
	}
	return order
}

// withKey adds a new key where Object.keys would list it.
func withKey(order []string, key string) []string {
	order = append(order, key)
	if isArrayIndex(key) {
		order = jsKeyOrder(order)
	}
	return order
}

// finish installs the working ruleset if the batch changed it.
func (b *batch) finish() {
	if !b.dirty {
		return
	}
	b.c.install(b.rs, sortedKeys(b.flags), sortedKeys(b.segments))
}

func sortedKeys(set map[string]struct{}) []string {
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// applyMessages applies stream events in batches of at most MaxStreamBatch.
// It returns false when one forced a resync; nothing after it is applied.
func (c *Client) applyMessages(msgs []sseMessage) bool {
	for len(msgs) > 0 {
		n := min(len(msgs), c.cfg.MaxStreamBatch)
		b := &batch{c: c, rs: c.latestRuleset()}
		ok := true
		for _, m := range msgs[:n] {
			if ok = c.applyMessage(b, m); !ok {
				break
			}
		}
		b.finish()
		if !ok {
			return false
		}
		msgs = msgs[n:]
	}
	return true
}

// applyMessage applies one stream event; false when it forced a resync.
func (c *Client) applyMessage(b *batch, m sseMessage) bool {
	if m.event != "put" && m.event != "patch" {
		return true
	}
	v, err := parseJSValue([]byte(m.data))
	if err != nil {
		c.cfg.Logger.Warn("ignored a malformed stream event", "event", m.event)
		return true
	}
	if m.event == "put" {
		resyncs := c.resyncs.Load()
		if !b.put(v) {
			// An invalid snapshot is skipped; one that failed its checksum
			// asked for a resync, which reopens the stream.
			return c.resyncs.Load() == resyncs
		}
		if m.hasID {
			c.lastEventID, c.hasLastEventID = m.id, true
		}
		return true
	}
	version, err := strconv.ParseInt(m.id, 10, 64)
	msg, isObj := v.(*jsObject)
	if !m.hasID || err != nil || version < 0 || version > maxSafeInteger || !isObj {
		return true
	}
	if !b.patch(msg, version) {
		return false
	}
	c.lastEventID, c.hasLastEventID = m.id, true
	return true
}

// --- Streaming and polling ---

// errStreamAuth ends the sync loops.
var errStreamAuth = errors.New("refused")

// streamLoop holds the stream open, polls while it is down, and backs off
// between reconnects.
func (c *Client) streamLoop() {
	attempt := 0
	var downSince, lastPoll time.Time
	for c.ctx.Err() == nil {
		received, wait, err := c.streamOnce()
		if errors.Is(err, errStreamAuth) || c.ctx.Err() != nil {
			c.setStreamUp(false)
			c.refreshStatus()
			return
		}
		if err != nil {
			c.cfg.Logger.Warn("stream disconnected", "error", err.Error())
		}
		if c.streamUp {
			downSince, lastPoll = time.Time{}, time.Time{}
		}
		c.setStreamUp(false)
		c.refreshStatus()
		now := c.cfg.now()
		if downSince.IsZero() {
			downSince = now
		}
		// A connection that ended in a checksum failure keeps backing off,
		// so a server that keeps sending something unverifiable isn't hammered.
		if received && c.checksumFailures == 0 {
			attempt = 0
		}
		delay := c.cfg.ReconnectInitial << min(attempt, 20)
		if delay > c.cfg.ReconnectMax || delay <= 0 {
			delay = c.cfg.ReconnectMax
		}
		attempt = min(attempt+1, 20)
		delay = time.Duration(float64(delay) * (0.5 + mrand.Float64()/2))
		delay = max(delay, wait)
		reconnectAt := now.Add(delay)
		// While the stream is down, poll so changes still arrive.
		for {
			next := reconnectAt
			if c.snap.Load() == nil && lastPoll.IsZero() {
				next = now
			} else if base := maxTime(downSince, lastPoll); base.Add(c.cfg.PollInterval).Before(next) {
				next = base.Add(c.cfg.PollInterval)
			}
			if !c.sleep(next.Sub(c.cfg.now())) {
				return
			}
			now = c.cfg.now()
			if next.Equal(reconnectAt) || !now.Before(reconnectAt) {
				break
			}
			lastPoll = now
			if c.poll() == errStreamAuth {
				return
			}
		}
	}
}

// setStreamUp records whether the stream is up, for the status and heartbeats.
func (c *Client) setStreamUp(up bool) {
	c.streamUp = up
	c.streaming.Store(up)
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// streamOnce runs one stream connection until it drops. received says
// whether any event arrived; wait is a Retry-After the server asked for.
func (c *Client) streamOnce() (received bool, wait time.Duration, err error) {
	ctx, cancel := context.WithCancel(c.ctx)
	defer cancel()
	idle := time.AfterFunc(c.cfg.StreamIdleTimeout, cancel)
	defer idle.Stop()
	req, err := c.newRequest(ctx, http.MethodGet, "/sdk/v1/stream", nil)
	if err != nil {
		return false, 0, err
	}
	req.Header.Set("Accept", "text/event-stream")
	if c.hasLastEventID {
		req.Header.Set("Last-Event-ID", c.lastEventID)
	}
	res, err := c.cfg.HTTPClient.Do(req)
	if err != nil {
		return false, 0, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden {
		c.fail(&AuthError{Status: res.StatusCode})
		return false, 0, errStreamAuth
	}
	if res.StatusCode != http.StatusOK {
		return false, retryAfter(res.Header), fmt.Errorf("stream answered %d", res.StatusCode)
	}
	c.setStreamUp(true)
	c.refreshStatus()
	parser := newSSEParser(c.cfg.MaxMessageBytes)
	buf := make([]byte, 32<<10)
	var msgs []sseMessage
	for {
		n, readErr := res.Body.Read(buf)
		if n > 0 {
			idle.Reset(c.cfg.StreamIdleTimeout)
			var perr error
			msgs, perr = parser.feed(buf[:n], msgs[:0])
			received = received || len(msgs) > 0
			if !c.applyMessages(msgs) {
				return received, 0, nil
			}
			if perr != nil {
				return received, 0, perr
			}
			c.refreshStatus()
		}
		if readErr != nil {
			if readErr == io.EOF {
				msgs = parser.end(msgs[:0])
				received = received || len(msgs) > 0
				c.applyMessages(msgs)
				return received, 0, errors.New("stream ended")
			}
			if ctx.Err() != nil && c.ctx.Err() == nil {
				return received, 0, errors.New("stream silent too long")
			}
			return received, 0, readErr
		}
	}
}

// pollLoop polls every PollInterval when streaming is off.
func (c *Client) pollLoop() {
	for {
		if c.poll() == errStreamAuth {
			return
		}
		if !c.sleep(c.cfg.PollInterval) {
			return
		}
	}
}

// poll makes one ETag-conditional fetch of the ruleset. With a ruleset in
// use it asks only for what changed since its version; a delta that does not
// apply costs one more request, for the whole ruleset.
func (c *Client) poll() error {
	ctx, cancel := context.WithTimeout(c.ctx, c.cfg.RequestTimeout)
	defer cancel()
	err := c.pollOnce(ctx, true)
	if err == errDeltaRefused && ctx.Err() == nil {
		err = c.pollOnce(ctx, false)
	}
	c.pollOK = err == nil
	if err != nil && err != errStreamAuth && c.ctx.Err() == nil {
		c.cfg.Logger.Warn("poll failed", "error", err.Error())
	}
	c.refreshStatus()
	return err
}

// errDeltaRefused means a delta did not apply and the whole ruleset is wanted.
var errDeltaRefused = errors.New("delta refused")

func (c *Client) pollOnce(ctx context.Context, useDelta bool) error {
	cur := c.latestRuleset()
	path := "/sdk/v1/ruleset"
	if useDelta && cur != nil {
		path += "?since=" + strconv.FormatInt(cur.Version, 10)
	}
	req, err := c.newRequest(ctx, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	if c.etag != "" {
		req.Header.Set("If-None-Match", c.etag)
	}
	res, err := c.cfg.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	switch {
	case res.StatusCode == http.StatusNotModified && cur != nil:
		return nil
	case res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden:
		c.fail(&AuthError{Status: res.StatusCode})
		return errStreamAuth
	case res.StatusCode != http.StatusOK:
		return fmt.Errorf("ruleset request answered %d", res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, int64(c.cfg.MaxMessageBytes)+1))
	if err != nil {
		return err
	}
	if len(body) > c.cfg.MaxMessageBytes {
		return errors.New("ruleset larger than MaxMessageBytes")
	}
	v, err := parseJSValue(body)
	if err != nil {
		return fmt.Errorf("ruleset is not JSON: %w", err)
	}
	b := &batch{c: c, rs: cur}
	if res.Header.Get(rulesetHeader) == "delta" {
		if !b.delta(v) {
			return errDeltaRefused
		}
	} else if !b.put(v) {
		return errors.New("ruleset refused")
	}
	b.finish()
	c.etag = res.Header.Get("ETag")
	return nil
}

// --- Evaluation ---

func (c *Client) evaluate(flagKey string, ctx Context) Evaluation {
	c.observe(ctx)
	s := c.snap.Load()
	if s == nil {
		return Evaluation{Reason: ReasonError, ErrorCode: ErrorProviderNotReady}
	}
	e := Evaluate(s.rs, flagKey, ctx)
	if e.Reason != ReasonError {
		c.recordExposure(flagKey, e.Variant, e.Reason, ctx)
	}
	return e
}

// Detail evaluates a flag and returns the full result; fallback is the
// value on any error.
func (c *Client) Detail(flagKey string, ctx Context, fallback any) Detail {
	e := c.evaluate(flagKey, ctx)
	if e.Reason == ReasonError {
		return Detail{Value: fallback, Reason: ReasonError, ErrorCode: e.ErrorCode}
	}
	return Detail{Value: e.Value, Variant: e.Variant, Reason: e.Reason, RuleID: e.RuleID}
}

func typed[T any](c *Client, flagKey string, ctx Context, fallback T) (T, Evaluation) {
	e := c.evaluate(flagKey, ctx)
	if e.Reason == ReasonError {
		return fallback, e
	}
	v, ok := e.Value.(T)
	if !ok {
		return fallback, Evaluation{Reason: ReasonError, ErrorCode: ErrorTypeMismatch}
	}
	return v, e
}

func detailOf[T any](v T, e Evaluation) Detail {
	if e.Reason == ReasonError {
		return Detail{Value: v, Reason: ReasonError, ErrorCode: e.ErrorCode}
	}
	return Detail{Value: v, Variant: e.Variant, Reason: e.Reason, RuleID: e.RuleID}
}

// BoolVariation returns a boolean flag's value, or fallback on any error.
func (c *Client) BoolVariation(flagKey string, ctx Context, fallback bool) bool {
	v, _ := typed(c, flagKey, ctx, fallback)
	return v
}

// StringVariation returns a string flag's value, or fallback on any error.
func (c *Client) StringVariation(flagKey string, ctx Context, fallback string) string {
	v, _ := typed(c, flagKey, ctx, fallback)
	return v
}

// NumberVariation returns a number flag's value, or fallback on any error.
func (c *Client) NumberVariation(flagKey string, ctx Context, fallback float64) float64 {
	v, _ := typed(c, flagKey, ctx, fallback)
	return v
}

// JSONVariation returns any flag's value as encoding/json would decode it,
// or fallback on any error.
func (c *Client) JSONVariation(flagKey string, ctx Context, fallback any) any {
	e := c.evaluate(flagKey, ctx)
	if e.Reason == ReasonError {
		return fallback
	}
	return e.Value
}

// BoolDetail is BoolVariation with the reason, variant and rule.
func (c *Client) BoolDetail(flagKey string, ctx Context, fallback bool) Detail {
	return detailOf(typed(c, flagKey, ctx, fallback))
}

// StringDetail is StringVariation with the reason, variant and rule.
func (c *Client) StringDetail(flagKey string, ctx Context, fallback string) Detail {
	return detailOf(typed(c, flagKey, ctx, fallback))
}

// NumberDetail is NumberVariation with the reason, variant and rule.
func (c *Client) NumberDetail(flagKey string, ctx Context, fallback float64) Detail {
	return detailOf(typed(c, flagKey, ctx, fallback))
}

// --- Events ---

// validContextKey: the server takes context keys of 1 to 1,024 UTF-16 units.
func validContextKey(key string) bool {
	return key != "" && utf16Len(key) <= 1024
}

func (c *Client) recordExposure(flag, variant string, reason Reason, ctx Context) {
	if c.cfg.DisableExposures || c.ctx.Err() != nil {
		return
	}
	c.evMu.Lock()
	defer c.evMu.Unlock()
	c.events.count(flag, variant, 1)
	if reason != ReasonSplit {
		return
	}
	key := CanonicalContextKey(ctx)
	k := exposureKey{flag, key}
	if !validContextKey(key) || c.seen.has(k) {
		return
	}
	if c.events.firstExposure(firstExposure{Flag: flag, Variant: variant, Key: key, At: c.cfg.now().UnixMilli()}) {
		c.seen.add(k)
	}
}

// Track records a conversion for ctx, such as a purchase, sent with the
// next flush. Experiment results count it for the variant of each flag the
// context was first served. It returns false, recording nothing, if the
// event key or context key is invalid, the client is closed, or MaxEvents
// events are already waiting.
func (c *Client) Track(event string, ctx Context) bool {
	return c.track(event, ctx, nil)
}

// TrackValue is Track with a value, such as a price, of at most 1e15 in size.
func (c *Client) TrackValue(event string, ctx Context, value float64) bool {
	if math.IsNaN(value) || math.Abs(value) > 1e15 {
		c.cfg.Logger.Warn("Track ignored an invalid value", "event", event)
		return false
	}
	return c.track(event, ctx, &value)
}

func (c *Client) track(event string, ctx Context, value *float64) bool {
	key := CanonicalContextKey(ctx)
	if !isKey(event) || !validContextKey(key) {
		c.cfg.Logger.Warn("Track ignored an invalid event", "event", event)
		return false
	}
	if c.ctx.Err() != nil {
		return false
	}
	c.observe(ctx)
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		c.cfg.Logger.Warn("Track could not make an event id", "error", err.Error())
		return false
	}
	conv := conversion{ID: hex.EncodeToString(id[:]), Event: event, Key: key, Value: value, At: c.cfg.now().UnixMilli()}
	c.evMu.Lock()
	defer c.evMu.Unlock()
	return c.events.conversion(conv)
}

func (c *Client) flushLoop() {
	t := time.NewTicker(c.cfg.FlushInterval)
	defer t.Stop()
	for {
		select {
		case <-t.C:
			ctx, cancel := context.WithTimeout(c.ctx, c.cfg.RequestTimeout)
			c.Flush(ctx)
			cancel()
		case <-c.ctx.Done():
			return
		}
	}
}

// Flush sends pending exposure counts, first exposures and conversions now,
// in requests packed to the server's limits. What can't be sent goes back
// into the bounded buffers and is retried after an exponential backoff
// (1 s doubling up to 60 s) or the server's Retry-After. A request the
// server refuses with a 4xx other than 429 is dropped: sending it again
// would not help. Then it sends what is new in the context catalog. Flush
// runs on a timer and at Close.
func (c *Client) Flush(ctx context.Context) {
	c.flushMu.Lock()
	defer c.flushMu.Unlock()
	c.flushEvents(ctx)
	c.sendCatalog(ctx)
}

func (c *Client) flushEvents(ctx context.Context) {
	c.evMu.Lock()
	if c.events.empty() || c.cfg.now().Before(c.retryAt) {
		c.evMu.Unlock()
		return
	}
	all, since := c.events.take(c.cfg.now().UnixMilli())
	c.evMu.Unlock()
	requests := packEvents(all)
	for i, r := range requests {
		wait, err := c.sendEvents(ctx, r)
		c.evMu.Lock()
		if err != nil {
			c.sendFailures++
			backoff := time.Second << min(c.sendFailures, 6)
			backoff = min(backoff, time.Minute)
			if wait > 0 {
				backoff = wait
			}
			c.retryAt = c.cfg.now().Add(backoff)
			for _, rest := range requests[i:] {
				c.events.merge(rest, since)
			}
			c.evMu.Unlock()
			c.cfg.Logger.Warn("could not send events; keeping them", "error", err.Error())
			return
		}
		c.sendFailures = 0
		c.evMu.Unlock()
	}
}

// sendEvents posts one request. An error means try again later.
func (c *Client) sendEvents(ctx context.Context, r eventBatch) (time.Duration, error) {
	body, err := json.Marshal(r)
	if err != nil {
		return 0, err
	}
	ctx, cancel := context.WithTimeout(ctx, c.cfg.RequestTimeout)
	defer cancel()
	req, err := c.newRequest(ctx, http.MethodPost, "/sdk/v1/events", body)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.cfg.HTTPClient.Do(req)
	if err != nil {
		return 0, err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests || res.StatusCode >= 500 {
		return retryAfter(res.Header), fmt.Errorf("events answered %d", res.StatusCode)
	}
	if res.StatusCode >= 300 {
		c.cfg.Logger.Warn("server refused events", "status", res.StatusCode)
	}
	return 0, nil
}

// --- Context catalog ---

// catalogResendInterval is how often the whole catalog is offered again, so
// the server keeps the attributes still in use; it forgets them after 30 days.
const catalogResendInterval = 24 * time.Hour

// observe adds the kinds and attributes of ctx to the catalog. Once this
// round has read its contexts, evaluations pass without taking the lock.
func (c *Client) observe(ctx Context) {
	if c.catalogFull.Load() || c.catalogDisabled.Load() || c.ctx.Err() != nil {
		return
	}
	c.catalogMu.Lock()
	defer c.catalogMu.Unlock()
	if c.catalog == nil {
		return
	}
	c.catalog.observe(ctx)
	if c.catalog.full() {
		c.catalogFull.Store(true)
	}
}

// CatalogDropped is how many attributes the context catalog's bounds kept
// out: 20 kinds, and 100 attributes of each.
func (c *Client) CatalogDropped() int64 {
	c.catalogMu.Lock()
	defer c.catalogMu.Unlock()
	if c.catalog == nil {
		return 0
	}
	return c.catalog.dropped
}

// sendCatalog posts the kinds and attributes evaluated since the last
// report the server took. A report that fails (429, 5xx, no answer) stays
// pending and goes with the next flush, after the server's Retry-After if
// it gave one. A server without the endpoint (404) turns reporting off. Any
// other refusal would refuse the same report again, so it counts as sent.
func (c *Client) sendCatalog(ctx context.Context) {
	c.catalogMu.Lock()
	cat := c.catalog
	now := c.cfg.now()
	if cat == nil || now.Before(c.catalogRetryAt) {
		c.catalogMu.Unlock()
		return
	}
	if now.Sub(c.catalogResentAt) >= catalogResendInterval {
		cat.resend()
		c.catalogResentAt = now
	}
	pending := cat.report()
	c.catalogFull.Store(false)
	c.catalogMu.Unlock()
	if pending == nil {
		return
	}
	status, wait, err := c.postCatalog(ctx, pending.report.encode())
	c.catalogMu.Lock()
	defer c.catalogMu.Unlock()
	switch {
	case err != nil:
		if wait > 0 {
			c.catalogRetryAt = c.cfg.now().Add(wait)
		}
		c.cfg.Logger.Warn("could not send the context catalog; keeping it", "error", err.Error())
	case status == http.StatusNotFound:
		c.catalog = nil
		c.catalogDisabled.Store(true)
		c.cfg.Logger.Warn("the server takes no context catalog; not reporting it")
	default:
		if status >= 300 {
			c.cfg.Logger.Warn("server refused the context catalog", "status", status)
		}
		pending.sent()
	}
}

// postCatalog posts one report. An error means try again later, after wait
// when the server said how long.
func (c *Client) postCatalog(ctx context.Context, body []byte) (int, time.Duration, error) {
	ctx, cancel := context.WithTimeout(ctx, c.cfg.RequestTimeout)
	defer cancel()
	req, err := c.newRequest(ctx, http.MethodPost, "/sdk/v1/contexts", body)
	if err != nil {
		return 0, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.cfg.HTTPClient.Do(req)
	if err != nil {
		return 0, 0, err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests || res.StatusCode >= 500 {
		return res.StatusCode, retryAfter(res.Header), fmt.Errorf("context catalog answered %d", res.StatusCode)
	}
	return res.StatusCode, 0, nil
}

// --- Heartbeats ---

// InstanceID names this client in heartbeats, and so on the admin's
// connected SDKs page. It is random per client.
func (c *Client) InstanceID() string { return c.instanceID }

// Heartbeats counts the heartbeats the server accepted.
func (c *Client) Heartbeats() int64 { return c.heartbeats.Load() }

// newInstanceID returns a random version 4 UUID.
func newInstanceID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

type heartbeatInstance struct {
	ID             string `json:"id"`
	SDK            string `json:"sdk"`
	Version        string `json:"version"`
	Runtime        string `json:"runtime"`
	Connection     string `json:"connection"`
	RulesetVersion *int64 `json:"rulesetVersion"`
	StartedAt      int64  `json:"startedAt"`
}

type heartbeatRequest struct {
	Instances []heartbeatInstance `json:"instances"`
}

// heartbeatInterval is the interval a heartbeat answer asks for, held to
// 10 s to 1 h, or fallback when it names none.
func heartbeatInterval(seconds *float64, fallback time.Duration) time.Duration {
	if seconds == nil || math.IsNaN(*seconds) || math.IsInf(*seconds, 0) {
		return fallback
	}
	// Compared as floats, so a huge answer can't overflow a Duration.
	ns := *seconds * float64(time.Second)
	switch {
	case ns >= float64(maxHeartbeatInterval):
		return maxHeartbeatInterval
	case ns <= float64(minHeartbeatInterval):
		return minHeartbeatInterval
	}
	return time.Duration(ns)
}

// heartbeatLoop sends the first beat with the first ruleset, so it says
// which one is in use, and then one per interval the server asks for. A
// failed beat is not retried early: the next one says the same, only later.
func (c *Client) heartbeatLoop() {
	first := time.NewTimer(c.cfg.HeartbeatInterval)
	select {
	case <-c.readyCh:
	case <-first.C:
	case <-c.ctx.Done():
	}
	first.Stop()
	failures := 0
	for c.ctx.Err() == nil {
		interval, err := c.heartbeat()
		if err != nil {
			if c.ctx.Err() != nil {
				return
			}
			// Once per outage: the stream or poll already reports a server that is down.
			if failures == 0 {
				c.cfg.Logger.Warn("could not send heartbeat", "error", err.Error())
			}
			failures++
		} else {
			failures = 0
			c.heartbeats.Add(1)
		}
		if !c.sleep(interval) {
			return
		}
	}
}

// heartbeat posts one beat and returns the interval until the next.
func (c *Client) heartbeat() (time.Duration, error) {
	interval := c.cfg.HeartbeatInterval
	instance := heartbeatInstance{
		ID:         c.instanceID,
		SDK:        "go",
		Version:    SDKVersion,
		Runtime:    "go " + strings.TrimPrefix(runtime.Version(), "go"),
		Connection: "poll",
		StartedAt:  c.startedAt,
	}
	if c.streaming.Load() {
		instance.Connection = "stream"
	}
	if s := c.snap.Load(); s != nil {
		v := s.rs.Version
		instance.RulesetVersion = &v
	}
	body, err := json.Marshal(heartbeatRequest{Instances: []heartbeatInstance{instance}})
	if err != nil {
		return interval, err
	}
	ctx, cancel := context.WithTimeout(c.ctx, c.cfg.RequestTimeout)
	defer cancel()
	req, err := c.newRequest(ctx, http.MethodPost, "/sdk/v1/heartbeat", body)
	if err != nil {
		return interval, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.cfg.HTTPClient.Do(req)
	if err != nil {
		return interval, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
		return interval, fmt.Errorf("heartbeat answered %d", res.StatusCode)
	}
	var answer struct {
		IntervalSeconds *float64 `json:"intervalSeconds"`
	}
	// An answer without a readable interval keeps the configured one.
	if json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&answer) != nil {
		answer.IntervalSeconds = nil
	}
	return heartbeatInterval(answer.IntervalSeconds, interval), nil
}

// Close stops syncing, sends pending events (bounded by ctx) and marks the
// client closed. Variations keep answering from the last ruleset.
func (c *Client) Close(ctx context.Context) {
	c.mu.Lock()
	closed := c.status == StatusClosed
	c.mu.Unlock()
	if closed {
		return
	}
	c.cancel()
	c.wg.Wait()
	c.pubMu.Lock()
	c.filesClosed = true
	c.stopFileWaitLocked()
	c.pubMu.Unlock()
	c.filesWG.Wait()
	c.setStatus(StatusClosed)
	c.Flush(ctx)
}
