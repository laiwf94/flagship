package flagship

import (
	"fmt"
	"sort"
	"sync"
	"unicode/utf8"
)

// A port of packages/core/src/regex.ts: a deliberately small pattern syntax
// compiled to a Thompson NFA and run by a Pike VM, so matching costs
// O(input × program) and a pattern typed into the admin UI can never pin a
// CPU. It accepts and rejects exactly the patterns the TypeScript engine
// does, with the same messages and positions (counted in code points), and
// matches the same inputs. Go's regexp is also linear, but its syntax and
// character classes differ, so it is not used here.

const (
	maxRepeat  = 100
	maxProgram = 4000
	maxRune    = 0x10ffff
	infinite   = -1
)

// patternError is a compile error at a code point position.
type patternError struct {
	msg string
	pos int
}

func (e *patternError) Error() string {
	return fmt.Sprintf("%s at position %d", e.msg, e.pos)
}

// runeSet is a sorted list of disjoint, non-adjacent inclusive ranges.
type runeSet []runeRange

type runeRange struct{ lo, hi rune }

func (s runeSet) has(r rune) bool {
	// Most sets have a handful of ranges; a linear scan beats a binary search.
	if len(s) <= 8 {
		for _, x := range s {
			if r < x.lo {
				return false
			}
			if r <= x.hi {
				return true
			}
		}
		return false
	}
	i := sort.Search(len(s), func(i int) bool { return s[i].hi >= r })
	return i < len(s) && s[i].lo <= r
}

func normalize(rs []runeRange) runeSet {
	if len(rs) == 0 {
		return runeSet{}
	}
	sorted := append([]runeRange(nil), rs...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].lo < sorted[j].lo })
	out := runeSet{sorted[0]}
	for _, r := range sorted[1:] {
		last := &out[len(out)-1]
		if r.lo <= last.hi+1 {
			if r.hi > last.hi {
				last.hi = r.hi
			}
			continue
		}
		out = append(out, r)
	}
	return out
}

func (s runeSet) complement() runeSet {
	out := runeSet{}
	next := rune(0)
	for _, r := range s {
		if r.lo > next {
			out = append(out, runeRange{next, r.lo - 1})
		}
		next = r.hi + 1
	}
	if next <= maxRune {
		out = append(out, runeRange{next, maxRune})
	}
	return out
}

func single(r rune) runeSet { return runeSet{{r, r}} }

var (
	digitSet = runeSet{{'0', '9'}}
	wordSet  = normalize([]runeRange{{'0', '9'}, {'A', 'Z'}, {'_', '_'}, {'a', 'z'}})
	// The set JavaScript's \s matches.
	spaceSet = normalize([]runeRange{
		{0x09, 0x0d}, {0x20, 0x20}, {0xa0, 0xa0}, {0x1680, 0x1680}, {0x2000, 0x200a},
		{0x2028, 0x2029}, {0x202f, 0x202f}, {0x205f, 0x205f}, {0x3000, 0x3000}, {0xfeff, 0xfeff},
	})
	dotSet = normalize([]runeRange{{0x0a, 0x0a}, {0x0d, 0x0d}, {0x2028, 0x2029}}).complement()
)

func isPunctuation(r rune) bool {
	switch r {
	case '\\', '^', '$', '.', '|', '?', '*', '+', '(', ')', '[', ']', '{', '}', '/', '-':
		return true
	}
	return false
}

type nodeKind uint8

const (
	nodeChar nodeKind = iota
	nodeStart
	nodeEnd
	nodeConcat
	nodeAlt
	nodeRepeat
)

type node struct {
	kind     nodeKind
	set      runeSet
	items    []*node
	sub      *node
	min, max int // max is infinite for no upper bound
}

type patternParser struct {
	cps []rune
	pos int
}

func (p *patternParser) fail(msg string, pos int) {
	panic(&patternError{msg, pos})
}

func (p *patternParser) peek() (rune, bool) {
	if p.pos < len(p.cps) {
		return p.cps[p.pos], true
	}
	return 0, false
}

func (p *patternParser) at(r rune) bool {
	c, ok := p.peek()
	return ok && c == r
}

func (p *patternParser) eat(r rune) bool {
	if p.at(r) {
		p.pos++
		return true
	}
	return false
}

func (p *patternParser) parse() *node {
	n := p.alternation()
	// alternation() only stops early at a ")" that has no "(".
	if p.pos < len(p.cps) {
		p.fail(`unmatched ")"`, p.pos)
	}
	return n
}

func (p *patternParser) alternation() *node {
	items := []*node{p.concatenation()}
	for p.eat('|') {
		items = append(items, p.concatenation())
	}
	if len(items) == 1 {
		return items[0]
	}
	return &node{kind: nodeAlt, items: items}
}

func (p *patternParser) concatenation() *node {
	items := []*node{}
	for {
		c, ok := p.peek()
		if !ok || c == '|' || c == ')' {
			break
		}
		items = append(items, p.repetition())
	}
	return &node{kind: nodeConcat, items: items}
}

func (p *patternParser) repetition() *node {
	atomStart := p.pos
	n := p.atom()
	for {
		at := p.pos
		var lo, hi int
		switch {
		case p.eat('*'):
			lo, hi = 0, infinite
		case p.eat('+'):
			lo, hi = 1, infinite
		case p.eat('?'):
			lo, hi = 0, 1
		case p.at('{'):
			lo, hi = p.braces()
		default:
			return n
		}
		if n.kind == nodeStart || n.kind == nodeEnd {
			p.fail("nothing to repeat", atomStart)
		}
		if n.kind == nodeRepeat {
			p.fail("quantifier after quantifier", at)
		}
		p.eat('?')
		n = &node{kind: nodeRepeat, sub: n, min: lo, max: hi}
	}
}

func (p *patternParser) braces() (int, int) {
	start := p.pos
	p.pos++
	lo := p.number()
	hi := lo
	if p.eat(',') {
		if p.at('}') {
			hi = infinite
		} else {
			hi = p.number()
		}
	}
	if !p.eat('}') {
		p.fail(`expected "}"`, p.pos)
	}
	if hi != infinite && hi < lo {
		p.fail("repeat range is backwards", start)
	}
	if lo > maxRepeat || (hi != infinite && hi > maxRepeat) {
		p.fail(fmt.Sprintf("repeat counts are limited to %d", maxRepeat), start)
	}
	return lo, hi
}

func (p *patternParser) number() int {
	start := p.pos
	n := 0
	for {
		c, ok := p.peek()
		if !ok || c < '0' || c > '9' {
			break
		}
		n = n*10 + int(c-'0')
		p.pos++
		if n > 1000000 {
			p.fail("number too large", start)
		}
	}
	if p.pos == start {
		p.fail("expected a number", start)
	}
	return n
}

func (p *patternParser) atom() *node {
	start := p.pos
	c, ok := p.peek()
	if !ok {
		p.fail("unexpected end of pattern", start)
	}
	p.pos++
	switch c {
	case '(':
		if p.eat('?') && !p.eat(':') {
			p.fail("lookaround and named groups are not supported", start)
		}
		inner := p.alternation()
		if !p.eat(')') {
			p.fail(`missing ")"`, start)
		}
		// Wrapped so that (?:a*)* reads as a repeated group, not a double quantifier.
		return &node{kind: nodeConcat, items: []*node{inner}}
	case '[':
		return &node{kind: nodeChar, set: p.charClass(start)}
	case '.':
		return &node{kind: nodeChar, set: dotSet}
	case '^':
		return &node{kind: nodeStart}
	case '$':
		return &node{kind: nodeEnd}
	case '\\':
		return &node{kind: nodeChar, set: p.escape(start, false)}
	case '*', '+', '?', '{':
		p.fail("nothing to repeat", start)
	case ']', '}':
		p.fail(fmt.Sprintf(`unescaped "%c"`, c), start)
	}
	return &node{kind: nodeChar, set: single(c)}
}

func (p *patternParser) escape(start int, inClass bool) runeSet {
	c, ok := p.peek()
	if !ok {
		p.fail(`pattern ends with "\"`, start)
	}
	p.pos++
	switch c {
	case 'd':
		return digitSet
	case 'D':
		return digitSet.complement()
	case 'w':
		return wordSet
	case 'W':
		return wordSet.complement()
	case 's':
		return spaceSet
	case 'S':
		return spaceSet.complement()
	case 't':
		return single('\t')
	case 'n':
		return single('\n')
	case 'r':
		return single('\r')
	}
	if isPunctuation(c) {
		return single(c)
	}
	if inClass || c < '0' || c > '9' {
		p.fail(fmt.Sprintf(`unsupported escape "\%c"`, c), start)
	}
	p.fail("backreferences are not supported", start)
	return nil
}

// classAtom reads one member of a class; cp is the single character it
// stands for, or -1 for escapes such as \d that can't end a range.
func (p *patternParser) classAtom() (runeSet, rune) {
	start := p.pos
	c, ok := p.peek()
	if !ok {
		p.fail(`missing "]"`, start)
	}
	p.pos++
	if c == '\\' {
		next, _ := p.peek()
		set := p.escape(start, true)
		switch {
		case isPunctuation(next):
			return set, next
		case next == 't':
			return set, '\t'
		case next == 'n':
			return set, '\n'
		case next == 'r':
			return set, '\r'
		}
		return set, -1
	}
	return single(c), c
}

func (p *patternParser) charClass(start int) runeSet {
	negated := p.eat('^')
	var parts []runeRange
	first := true
	for first || !p.at(']') {
		if _, ok := p.peek(); !ok {
			p.fail(`missing "]"`, start)
		}
		if first && p.at(']') {
			p.fail("empty character class", start)
		}
		first = false
		loSet, lo := p.classAtom()
		if p.at('-') && !(p.pos+1 < len(p.cps) && p.cps[p.pos+1] == ']') {
			p.pos++
			at := p.pos
			_, hi := p.classAtom()
			if lo < 0 || hi < 0 {
				p.fail("a range needs single characters at both ends", at)
			}
			if hi < lo {
				p.fail("range out of order", at)
			}
			parts = append(parts, runeRange{lo, hi})
		} else {
			parts = append(parts, loSet...)
		}
	}
	p.pos++
	set := normalize(parts)
	if negated {
		return set.complement()
	}
	return set
}

type opcode uint8

const (
	opChar opcode = iota
	opSplit
	opJmp
	opStart
	opEnd
	opMatch
)

type inst struct {
	op   opcode
	a, b int32 // split targets, or the jump target in a
	set  runeSet
}

type compiledPattern struct {
	source  string
	program []inst
}

type patternCompiler struct {
	program []inst
}

func (c *patternCompiler) emit(i inst) int {
	if len(c.program) >= maxProgram {
		panic(&patternError{"pattern is too complex", 0})
	}
	c.program = append(c.program, i)
	return len(c.program) - 1
}

func (c *patternCompiler) compile(n *node) {
	switch n.kind {
	case nodeChar:
		c.emit(inst{op: opChar, set: n.set})
	case nodeStart:
		c.emit(inst{op: opStart})
	case nodeEnd:
		c.emit(inst{op: opEnd})
	case nodeConcat:
		for _, item := range n.items {
			c.compile(item)
		}
	case nodeAlt:
		var jumps []int
		for i, item := range n.items {
			if i == len(n.items)-1 {
				c.compile(item)
				break
			}
			split := c.emit(inst{op: opJmp, a: -1})
			c.compile(item)
			jumps = append(jumps, c.emit(inst{op: opJmp, a: -1}))
			c.program[split] = inst{op: opSplit, a: int32(split + 1), b: int32(len(c.program))}
		}
		for _, j := range jumps {
			c.program[j] = inst{op: opJmp, a: int32(len(c.program))}
		}
	case nodeRepeat:
		for i := 0; i < n.min; i++ {
			c.compile(n.sub)
		}
		if n.max == infinite {
			split := c.emit(inst{op: opJmp, a: -1})
			c.compile(n.sub)
			c.emit(inst{op: opJmp, a: int32(split)})
			c.program[split] = inst{op: opSplit, a: int32(split + 1), b: int32(len(c.program))}
			return
		}
		var splits []int
		for i := n.min; i < n.max; i++ {
			splits = append(splits, c.emit(inst{op: opJmp, a: -1}))
			c.compile(n.sub)
		}
		for _, s := range splits {
			c.program[s] = inst{op: opSplit, a: int32(s + 1), b: int32(len(c.program))}
		}
	}
}

// compilePattern compiles a pattern or returns a *patternError.
func compilePattern(source string) (cp *compiledPattern, err error) {
	if utf16Len(source) > maxRegexPatternLength {
		return nil, &patternError{
			fmt.Sprintf("patterns are limited to %d characters", maxRegexPatternLength),
			maxRegexPatternLength,
		}
	}
	defer func() {
		if r := recover(); r != nil {
			pe, ok := r.(*patternError)
			if !ok {
				panic(r)
			}
			cp, err = nil, pe
		}
	}()
	parser := &patternParser{cps: []rune(source)}
	ast := parser.parse()
	c := &patternCompiler{}
	c.compile(ast)
	c.program = append(c.program, inst{op: opMatch})
	return &compiledPattern{source: source, program: c.program}, nil
}

// patternProblem describes what is wrong with a pattern, or returns "".
func patternProblem(source string) string {
	if _, err := compilePattern(source); err != nil {
		return err.Error()
	}
	return ""
}

// vmState is the Pike VM's scratch space, pooled so a search allocates
// nothing once warm.
type vmState struct {
	current, next, stack []int32
	mark                 []uint32
	generation           uint32
}

var vmPool = sync.Pool{New: func() any { return &vmState{} }}

// search reports whether input contains a match. Inputs longer than 1,024
// UTF-16 units never match, which keeps the worst case at about
// 1,024 × 4,000 steps.
func (cp *compiledPattern) search(input string) bool {
	if len(input) > maxRegexInputLength && utf16Len(input) > maxRegexInputLength {
		return false
	}
	prog := cp.program
	vm := vmPool.Get().(*vmState)
	defer vmPool.Put(vm)
	if cap(vm.mark) < len(prog) {
		vm.mark = make([]uint32, len(prog))
		vm.generation = 0
	}
	mark := vm.mark[:len(prog)]
	// A fresh generation per search; on wrap-around, clear the marks.
	next := func() {
		vm.generation++
		if vm.generation == 0 {
			for i := range vm.mark {
				vm.mark[i] = 0
			}
			vm.generation = 1
		}
	}
	next()
	current, upcoming := vm.current[:0], vm.next[:0]
	n := len(input)

	// add follows epsilon edges from pc at byte offset i into list and
	// reports whether Match is reachable.
	add := func(list []int32, pc int32, i int) ([]int32, bool) {
		stack := append(vm.stack[:0], pc)
		matched := false
		for len(stack) > 0 {
			p := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if mark[p] == vm.generation {
				continue
			}
			mark[p] = vm.generation
			in := &prog[p]
			switch in.op {
			case opJmp:
				stack = append(stack, in.a)
			case opSplit:
				stack = append(stack, in.b, in.a)
			case opStart:
				if i == 0 {
					stack = append(stack, p+1)
				}
			case opEnd:
				if i == n {
					stack = append(stack, p+1)
				}
			case opMatch:
				matched = true
			case opChar:
				list = append(list, p)
			}
		}
		vm.stack = stack
		return list, matched
	}

	// A pattern that starts with ^ can only begin at position 0.
	anchored := len(prog) > 0 && prog[0].op == opStart
	found := false
	for i := 0; i <= n; {
		if i == 0 || !anchored {
			var hit bool
			if current, hit = add(current, 0, i); hit {
				found = true
				break
			}
		}
		if i == n || (anchored && len(current) == 0) {
			break
		}
		r, size := utf8.DecodeRuneInString(input[i:])
		next()
		upcoming = upcoming[:0]
		for _, pc := range current {
			in := &prog[pc]
			if in.op != opChar || !in.set.has(r) {
				continue
			}
			var hit bool
			if upcoming, hit = add(upcoming, pc+1, i+size); hit {
				found = true
				break
			}
		}
		if found {
			break
		}
		// The next round adds its start thread under the same generation, so
		// it can't duplicate a thread already in the list.
		current, upcoming = upcoming, current
		i += size
	}
	vm.current, vm.next = current[:0], upcoming[:0]
	return found
}

var patternCache = struct {
	sync.RWMutex
	m map[string]*compiledPattern
}{m: map[string]*compiledPattern{}}

const patternCacheLimit = 1000

// matchesPattern compiles (through a small cache) and searches. A pattern
// that does not compile never matches; validation keeps those out of rules,
// and parsed rulesets carry their patterns compiled already.
func matchesPattern(source, input string) bool {
	patternCache.RLock()
	cp, ok := patternCache.m[source]
	patternCache.RUnlock()
	if !ok {
		cp, _ = compilePattern(source)
		patternCache.Lock()
		if len(patternCache.m) >= patternCacheLimit {
			patternCache.m = map[string]*compiledPattern{}
		}
		patternCache.m[source] = cp
		patternCache.Unlock()
	}
	return cp != nil && cp.search(input)
}
