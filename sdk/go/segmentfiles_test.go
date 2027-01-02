package flagship

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// --- Membership files on the fake server ---

func (s *fakeServer) segmentFileHandler(w http.ResponseWriter, r *http.Request) {
	sha := r.PathValue("sha")
	s.mu.Lock()
	s.fileRequests = append(s.fileRequests, sha)
	s.fileHeaders = append(s.fileHeaders, r.Header.Clone())
	n := 0
	for _, h := range s.fileRequests {
		if h == sha {
			n++
		}
	}
	gate, answer, data := s.fileGate, s.fileAnswer, s.segmentFiles[sha]
	s.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-r.Context().Done():
			return
		}
	}
	if answer != nil && answer(w, sha, n) {
		return
	}
	if data == nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	w.Header().Set("ETag", `"`+sha+`"`)
	_, _ = w.Write(data)
}

func fileHash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// addFile serves a membership file of keys and returns its SHA-256.
func (s *fakeServer) addFile(keys []string) string {
	data := buildBigSegment(keys)
	sha := fileHash(data)
	s.set(func(s *fakeServer) {
		if s.segmentFiles == nil {
			s.segmentFiles = map[string][]byte{}
		}
		s.segmentFiles[sha] = data
	})
	return sha
}

func (s *fakeServer) fileRequestsFor(sha string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, h := range s.fileRequests {
		if h == sha {
			n++
		}
	}
	return n
}

// gate holds every membership file answer until the returned function is called.
func (s *fakeServer) gate() func() {
	g := make(chan struct{})
	s.set(func(s *fakeServer) { s.fileGate = g })
	var once sync.Once
	return func() { once.Do(func() { close(g) }) }
}

func keyRange(from, to int) []string {
	keys := make([]string, 0, to-from)
	for i := from; i < to; i++ {
		keys = append(keys, fmt.Sprintf("user-%d", i))
	}
	return keys
}

func bigSegmentOf(key, file string, included ...string) string {
	if file == "" {
		return segmentOf(key, included...)
	}
	plain := segmentOf(key, included...)
	return strings.TrimSuffix(plain, "}") + fmt.Sprintf(`,"memberFile":%q}`, file)
}

func member(c *Client, flag string, i int) bool {
	return c.BoolVariation(flag, Context{"key": fmt.Sprintf("user-%d", i)}, false)
}

func (c *Client) heldFiles() []string {
	c.pubMu.Lock()
	defer c.pubMu.Unlock()
	out := make([]string, 0, len(c.files))
	for h := range c.files {
		out = append(out, h)
	}
	slices.Sort(out)
	return out
}

func (c *Client) fetchingFiles() int {
	c.pubMu.Lock()
	defer c.pubMu.Unlock()
	return len(c.fetching)
}

func segmentFileErrors(r *recorder) []string {
	var out []string
	for _, err := range r.errorList() {
		var se *SegmentFileError
		if errors.As(err, &se) {
			out = append(out, se.Reason)
		}
	}
	return out
}

func hasMessage(list []string, part string) bool {
	for _, m := range list {
		if strings.Contains(m, part) {
			return true
		}
	}
	return false
}

// --- Tests ---

func TestSegmentFileFirstRulesetWaitsForItsFile(t *testing.T) {
	s := newFakeServer(t)
	sha := s.addFile(keyRange(0, 2000))
	open := s.gate()
	f := newFixture(1, map[string]string{"m": segmentRuleFlag("m", "big")})
	f.segments["big"] = bigSegmentOf("big", sha, "listed")
	c := start(t, testConfig(s))
	r := record(c)
	s.nextStream(t).send(f.put())
	waitFor(t, "the file request", func() bool { return s.fileRequestsFor(sha) == 1 })

	if c.Status() != StatusInitializing || c.Version() != -1 || c.Ruleset() != nil {
		t.Fatalf("in use before its file arrived: %s %d", c.Status(), c.Version())
	}
	if d := c.BoolDetail("m", user, false); d.ErrorCode != ErrorProviderNotReady {
		t.Fatalf("evaluated before the file arrived: %+v", d)
	}
	if c.Checksum() != f.checksum() {
		t.Fatal("Checksum should name the verified ruleset waiting for its file")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	if c.WaitForReady(ctx) {
		t.Fatal("ready before the file arrived")
	}
	cancel()

	open()
	ready(t, c)
	if c.Status() != StatusReady || c.Version() != 1 || c.SegmentFiles() != 1 {
		t.Fatalf("status %s version %d files %d", c.Status(), c.Version(), c.SegmentFiles())
	}
	for _, i := range []int{0, 1, 999, 1999} {
		if !member(c, "m", i) {
			t.Fatalf("user-%d should be a member", i)
		}
	}
	if member(c, "m", 2000) || member(c, "m", 123456) {
		t.Fatal("a non-member was included")
	}
	if !c.BoolVariation("m", Context{"key": "listed"}, false) {
		t.Fatal("the include list no longer applies")
	}
	s.mu.Lock()
	h := s.fileHeaders[0]
	s.mu.Unlock()
	if h.Get("Authorization") != "Bearer fss_test" || !strings.HasPrefix(h.Get("User-Agent"), "flagship-go/") {
		t.Fatalf("file request headers %v", h)
	}
	if len(r.changeList()) != 0 || len(r.errorList()) != 0 {
		t.Fatalf("changes %v errors %v", r.changeList(), r.errorList())
	}
}

func TestSegmentFilePatchWaitsWhilePatchesStack(t *testing.T) {
	s := newFakeServer(t)
	oldFile := s.addFile(keyRange(0, 1000))
	f := newFixture(1, map[string]string{"m": segmentRuleFlag("m", "big")})
	f.segments["big"] = bigSegmentOf("big", oldFile)
	c := start(t, testConfig(s))
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)
	r := record(c)

	newFile := s.addFile(keyRange(1000, 2000))
	open := s.gate()
	conn.send(f.patch("segment", "big", bigSegmentOf("big", newFile)))
	conn.send(f.patch("flag", "a", boolFlag("a", true)))
	waitFor(t, "the new file request", func() bool { return s.fileRequestsFor(newFile) == 1 })
	waitFor(t, "both patches", func() bool { return c.Checksum() == f.checksum() })

	// The old ruleset stays in use, with its file, until the new file arrives.
	if c.Version() != 1 || !member(c, "m", 5) || member(c, "m", 1500) || c.BoolVariation("a", user, false) {
		t.Fatalf("the waiting ruleset went into use early (version %d)", c.Version())
	}
	if len(r.changeList()) != 0 {
		t.Fatalf("change before the swap: %v", r.changeList())
	}

	open()
	waitFor(t, "the swap", func() bool { return c.Version() == 3 })
	if member(c, "m", 5) || !member(c, "m", 1500) || !c.BoolVariation("a", user, false) {
		t.Fatal("the new ruleset is not the one in use")
	}
	ch := r.changeList()
	if len(ch) != 1 || ch[0].Version != 3 || strings.Join(ch[0].Flags, ",") != "a" || strings.Join(ch[0].Segments, ",") != "big" {
		t.Fatalf("changes %+v", ch)
	}
	if got := c.heldFiles(); len(got) != 1 || got[0] != newFile {
		t.Fatalf("held files %v, want only the new one", got)
	}
	if c.SegmentFiles() != 2 || c.Resyncs() != 0 || len(r.errorList()) != 0 {
		t.Fatalf("files %d resyncs %d errors %v", c.SegmentFiles(), c.Resyncs(), r.errorList())
	}
}

func TestSegmentFileHeldIsReused(t *testing.T) {
	s := newFakeServer(t)
	sha := s.addFile(keyRange(0, 100))
	f := newFixture(1, map[string]string{"m": segmentRuleFlag("m", "big"), "n": segmentRuleFlag("n", "big2")})
	f.segments["big"] = bigSegmentOf("big", sha)
	f.segments["big2"] = bigSegmentOf("big2", sha)
	c := start(t, testConfig(s))
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)
	if !member(c, "m", 7) || !member(c, "n", 7) {
		t.Fatal("both segments should hold the file")
	}

	// A new segment naming a held file goes into use with no request.
	open := s.gate()
	defer open()
	conn.send(f.patch("segment", "big3", bigSegmentOf("big3", sha)))
	conn.send(f.patch("flag", "o", segmentRuleFlag("o", "big3")))
	waitFor(t, "the patches", func() bool { return c.Version() == 3 })
	if !member(c, "o", 7) || member(c, "o", 100) {
		t.Fatal("the new segment should hold the file")
	}
	if n := s.fileRequestsFor(sha); n != 1 || c.SegmentFiles() != 1 {
		t.Fatalf("%d requests and %d files for one file", n, c.SegmentFiles())
	}
}

func TestSegmentFilesWithPolledDeltasAndSnapshots(t *testing.T) {
	s := newFakeServer(t)
	fileA := s.addFile(keyRange(0, 10))
	f := newFixture(10, map[string]string{"m": segmentRuleFlag("m", "big")})
	f.segments["big"] = bigSegmentOf("big", fileA)
	h := newHistory(s, f)
	c := start(t, pollingConfig(s))
	r := record(c)
	ready(t, c)
	if !member(c, "m", 3) {
		t.Fatal("the first polled ruleset should hold its file")
	}

	// A delta naming a new file waits for it; later polls ask from the
	// waiting ruleset, and the delta after it stacks on top.
	fileB := s.addFile(keyRange(10, 20))
	open := s.gate()
	f.segments["big"] = bigSegmentOf("big", fileB)
	f.version = 11
	h.publish(f)
	waitFor(t, "the new file request", func() bool { return s.fileRequestsFor(fileB) == 1 })
	f.flags["a"] = boolFlag("a", true)
	f.version = 12
	h.publish(f)
	waitFor(t, "the second delta", func() bool { return slices.Contains(s.urls(), "/sdk/v1/ruleset?since=11") })
	waitFor(t, "the second delta's checksum", func() bool { return c.Checksum() == f.checksum() })
	if c.Version() != 10 || !member(c, "m", 3) {
		t.Fatalf("version %d went into use before its file", c.Version())
	}
	open()
	waitFor(t, "the swap", func() bool { return c.Version() == 12 })
	if member(c, "m", 3) || !member(c, "m", 13) || !c.BoolVariation("a", user, false) {
		t.Fatal("the delta ruleset is not the one in use")
	}
	if c.Deltas() < 2 {
		t.Fatalf("%d deltas", c.Deltas())
	}

	// A whole snapshot naming another file, when the server sends no delta.
	fileC := s.addFile(keyRange(20, 30))
	s.set(func(s *fakeServer) { s.deltaFor = nil })
	f.segments["big"] = bigSegmentOf("big", fileC)
	f.version = 13
	h.publish(f)
	waitFor(t, "the snapshot", func() bool { return c.Version() == 13 })
	if member(c, "m", 13) || !member(c, "m", 23) {
		t.Fatal("the snapshot's file is not attached")
	}
	var last ChangeEvent
	for _, e := range r.changeList() {
		last = e
	}
	if last.Version != 13 || strings.Join(last.Segments, ",") != "big" {
		t.Fatalf("last change %+v", last)
	}
	if got := c.heldFiles(); len(got) != 1 || got[0] != fileC {
		t.Fatalf("held files %v", got)
	}
}

func TestSegmentFileMismatchIsRetried(t *testing.T) {
	s := newFakeServer(t)
	sha := s.addFile(keyRange(0, 50))
	wrong := buildBigSegment(keyRange(50, 100))
	s.set(func(s *fakeServer) {
		s.fileAnswer = func(w http.ResponseWriter, _ string, n int) bool {
			switch n {
			case 1:
				_, _ = w.Write(wrong)
			case 2:
				w.WriteHeader(http.StatusServiceUnavailable)
			default:
				return false
			}
			return true
		}
	})
	f := newFixture(1, map[string]string{"m": segmentRuleFlag("m", "big")})
	f.segments["big"] = bigSegmentOf("big", sha)
	c := start(t, testConfig(s))
	r := record(c)
	s.nextStream(t).send(f.put())
	ready(t, c)
	if !member(c, "m", 1) || member(c, "m", 60) {
		t.Fatal("the wrong file was attached")
	}
	if n := s.fileRequestsFor(sha); n != 3 {
		t.Fatalf("%d requests, want 3", n)
	}
	errs := segmentFileErrors(r)
	if len(errs) != 2 || !strings.Contains(errs[0], "does not match its hash") || !strings.Contains(errs[1], "answered 503") {
		t.Fatalf("errors %q", errs)
	}
	if !strings.Contains(errs[0], sha[:12]) || strings.Contains(errs[0], sha[:13]) {
		t.Fatalf("errors should name the file by its first 12 digits: %q", errs[0])
	}
}

func TestSegmentFileRefusedTooLargeAndInvalid(t *testing.T) {
	s := newFakeServer(t)
	garbage := []byte("FSBS not a membership file")
	sha := fileHash(garbage)
	s.set(func(s *fakeServer) {
		s.segmentFiles = map[string][]byte{sha: garbage}
		s.fileAnswer = func(w http.ResponseWriter, _ string, n int) bool {
			switch n {
			case 1:
				w.WriteHeader(http.StatusForbidden)
			case 2:
				w.Header().Set("Content-Length", fmt.Sprint(maxSegmentFileBytes+1))
				w.WriteHeader(http.StatusOK)
			default:
				return false
			}
			return true
		}
	})
	f := newFixture(1, map[string]string{"m": segmentRuleFlag("m", "big")})
	f.segments["big"] = bigSegmentOf("big", sha, "listed")
	cfg := testConfig(s)
	cfg.SegmentFileWait = 300 * time.Millisecond
	c := start(t, cfg)
	r := record(c)
	s.nextStream(t).send(f.put())
	ready(t, c)
	waitFor(t, "a third attempt", func() bool { return s.fileRequestsFor(sha) >= 3 })
	waitFor(t, "its error", func() bool { return hasMessage(segmentFileErrors(r), "is invalid") })

	var auth *AuthError
	for _, err := range r.errorList() {
		if errors.As(err, &auth) {
			break
		}
	}
	if auth == nil || auth.Status != http.StatusForbidden {
		t.Fatalf("no 403 reported in %v", r.errorList())
	}
	errs := segmentFileErrors(r)
	for _, want := range []string{"is too large", "is invalid: big segment", "using a ruleset without 1 membership file(s)"} {
		if !hasMessage(errs, want) {
			t.Fatalf("no %q in %q", want, errs)
		}
	}
	// The ruleset went into use without the file: its list and rules still apply.
	if member(c, "m", 1) || !c.BoolVariation("m", Context{"key": "listed"}, false) || c.SegmentFiles() != 0 {
		t.Fatal("a file that never arrived should include nobody")
	}
	if c.Status() != StatusReady {
		t.Fatalf("status %s", c.Status())
	}
}

func TestSegmentFileWaitTimesOutAndLateFileIsAttached(t *testing.T) {
	s := newFakeServer(t)
	sha := s.addFile(keyRange(0, 500))
	open := s.gate()
	f := newFixture(1, map[string]string{"m": segmentRuleFlag("m", "big")})
	f.segments["big"] = bigSegmentOf("big", sha)
	cfg := testConfig(s)
	cfg.SegmentFileWait = 100 * time.Millisecond
	c := start(t, cfg)
	r := record(c)
	conn := s.nextStream(t)
	began := time.Now()
	conn.send(f.put())
	ready(t, c)
	if waited := time.Since(began); waited < 90*time.Millisecond {
		t.Fatalf("went into use after %v, before SegmentFileWait", waited)
	}
	if member(c, "m", 1) {
		t.Fatal("a missing file should include nobody")
	}
	if errs := segmentFileErrors(r); len(errs) != 1 || !strings.Contains(errs[0], "using a ruleset without 1 membership file(s)") {
		t.Fatalf("errors %q", errs)
	}

	// Rulesets naming an overdue file no longer wait for it.
	conn.send(f.patch("flag", "a", boolFlag("a", true)))
	waitFor(t, "the patch", func() bool { return c.Version() == 2 })
	if member(c, "m", 1) {
		t.Fatal("the file is not here yet")
	}

	open()
	waitFor(t, "the late file", func() bool { return member(c, "m", 1) })
	ch := r.changeList()
	if len(ch) != 2 || ch[1].Version != 2 || len(ch[1].Flags) != 0 || strings.Join(ch[1].Segments, ",") != "big" {
		t.Fatalf("changes %+v", ch)
	}
	if c.SegmentFiles() != 1 || c.Checksum() != f.checksum() {
		t.Fatalf("files %d", c.SegmentFiles())
	}
	// Later patches build on the ruleset holding the file.
	conn.send(f.patch("flag", "b", boolFlag("b", true)))
	waitFor(t, "the next patch", func() bool { return c.Version() == 3 })
	if !member(c, "m", 1) || s.fileRequestsFor(sha) != 1 {
		t.Fatal("the file was lost or fetched again")
	}
}

func TestSegmentFilesNoRulesetNamesAreDropped(t *testing.T) {
	s := newFakeServer(t)
	fileA := s.addFile(keyRange(0, 10))
	f := newFixture(1, map[string]string{"m": segmentRuleFlag("m", "big")})
	f.segments["big"] = bigSegmentOf("big", fileA)
	c := start(t, testConfig(s))
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)

	// A file named only by a ruleset that was replaced before it arrived
	// is not kept, and the replacement doesn't wait for it.
	fileB := s.addFile(keyRange(10, 20))
	open := s.gate()
	conn.send(f.patch("segment", "big", bigSegmentOf("big", fileB)))
	waitFor(t, "the file request", func() bool { return s.fileRequestsFor(fileB) == 1 })
	conn.send(f.patch("segment", "big", bigSegmentOf("big", "", "user-15")))
	waitFor(t, "the patch without a file", func() bool { return c.Version() == 3 })
	if got := c.heldFiles(); len(got) != 0 {
		t.Fatalf("held files %v after no ruleset names them", got)
	}
	if member(c, "m", 1) || !member(c, "m", 15) {
		t.Fatal("the segment should hold only its list")
	}
	open()
	waitFor(t, "the fetch to end", func() bool { return c.fetchingFiles() == 0 })
	if got := c.heldFiles(); len(got) != 0 || c.SegmentFiles() != 1 {
		t.Fatalf("held files %v, %d fetched", got, c.SegmentFiles())
	}
}

func TestCloseWhileFetchingASegmentFile(t *testing.T) {
	s := newFakeServer(t)
	sha := s.addFile(keyRange(0, 10))
	open := s.gate()
	defer open()
	f := newFixture(1, map[string]string{"m": segmentRuleFlag("m", "big")})
	f.segments["big"] = bigSegmentOf("big", sha)
	cfg := testConfig(s)
	cfg.SegmentFileWait = time.Hour
	c := start(t, cfg)
	s.nextStream(t).send(f.put())
	waitFor(t, "the file request", func() bool { return s.fileRequestsFor(sha) == 1 })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	closed := make(chan struct{})
	go func() {
		c.Close(ctx)
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("Close waited for the file")
	}
	if c.Status() != StatusClosed || c.Ruleset() != nil || c.fetchingFiles() != 0 {
		t.Fatalf("status %s after Close", c.Status())
	}
}

func TestConcurrentEvaluationWhileSegmentFilesChange(t *testing.T) {
	s := newFakeServer(t)
	even := s.addFile(keyRange(0, 200))
	odd := s.addFile(keyRange(200, 400))
	f := newFixture(1, map[string]string{"m": segmentRuleFlag("m", "big")})
	f.segments["big"] = bigSegmentOf("big", even)
	cfg := testConfig(s)
	cfg.SegmentFileWait = 20 * time.Millisecond
	c := start(t, cfg)
	conn := s.nextStream(t)
	conn.send(f.put())
	ready(t, c)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				member(c, "m", (g*37+i)%400)
				c.Checksum()
				_ = c.Ruleset()
			}
		}(g)
	}
	for i := 0; i < 40; i++ {
		file := odd
		if i%2 == 1 {
			file = even
		}
		conn.send(f.patch("segment", "big", bigSegmentOf("big", file)))
		if i%5 == 0 {
			conn.send(f.patch("flag", "a", boolFlag("a", i%2 == 0)))
		}
	}
	waitFor(t, "every patch", func() bool { return c.Version() == f.version })
	close(stop)
	wg.Wait()
	// The last patch named the even file.
	if !member(c, "m", 5) || member(c, "m", 205) || c.Checksum() != f.checksum() {
		t.Fatal("the last ruleset is not the one in use")
	}
}
