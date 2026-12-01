package flagship

// Semantic Versioning 2.0.0 parsing and precedence, as in
// packages/core/src/semver.ts: a missing minor or patch reads as 0, a
// leading "v" is ignored, build metadata is parsed and ignored for
// precedence. The grammar is that file's regular expression, parsed by hand
// so a comparison allocates nothing: every choice in it is decided by the
// next character, so no backtracking is needed.

type semVer struct {
	major, minor, patch uint64
	// prerelease is the raw dot-separated identifier list, "" when absent.
	prerelease string
}

const maxSemverLength = 256

func isDigit(c byte) bool { return c >= '0' && c <= '9' }

func isIdentChar(c byte) bool { return isAlnum(c) || c == '-' }

// safeUint parses a run of digits as JavaScript's Number would, failing when
// the value is above Number.MAX_SAFE_INTEGER.
func safeUint(s string) (uint64, bool) {
	var n uint64
	for i := 0; i < len(s); i++ {
		n = n*10 + uint64(s[i]-'0')
		if n > maxSafeInteger {
			return 0, false
		}
	}
	return n, true
}

// numericPart reads "0|[1-9]\d*" at s[i:] and returns its end, or -1.
func numericPart(s string, i int) int {
	if i >= len(s) || !isDigit(s[i]) {
		return -1
	}
	if s[i] == '0' {
		return i + 1
	}
	j := i + 1
	for j < len(s) && isDigit(s[j]) {
		j++
	}
	return j
}

// identifiers reads one or more [0-9A-Za-z-]+ joined by "." from s[i:],
// checking each with ok, and returns the end, or -1.
func identifiers(s string, i int, ok func(string) bool) int {
	for {
		j := i
		for j < len(s) && isIdentChar(s[j]) {
			j++
		}
		if j == i || !ok(s[i:j]) {
			return -1
		}
		if j < len(s) && s[j] == '.' {
			i = j + 1
			continue
		}
		return j
	}
}

func allDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if !isDigit(s[i]) {
			return false
		}
	}
	return true
}

// prereleaseID accepts "0|[1-9]\d*" or "\d*[A-Za-z-][0-9A-Za-z-]*", and a
// numeric identifier only when it is a safe integer.
func prereleaseID(id string) bool {
	if !allDigits(id) {
		return true
	}
	if len(id) > 1 && id[0] == '0' {
		return false
	}
	_, ok := safeUint(id)
	return ok
}

func anyIdentifier(string) bool { return true }

func parseSemver(s string) (semVer, bool) {
	var v semVer
	// Every accepted character is ASCII, so a byte length over the limit
	// means either too many UTF-16 units or a character the grammar refuses.
	if len(s) > maxSemverLength {
		return v, false
	}
	i := 0
	if i < len(s) && s[i] == 'v' {
		i++
	}
	nums := [3]uint64{}
	for part := 0; part < 3; part++ {
		if part > 0 {
			if i >= len(s) || s[i] != '.' {
				break
			}
			i++
		}
		j := numericPart(s, i)
		if j < 0 {
			return v, false
		}
		n, ok := safeUint(s[i:j])
		if !ok {
			return v, false
		}
		nums[part] = n
		i = j
	}
	if i < len(s) && s[i] == '-' {
		j := identifiers(s, i+1, prereleaseID)
		if j < 0 {
			return v, false
		}
		v.prerelease = s[i+1 : j]
		i = j
	}
	if i < len(s) && s[i] == '+' {
		j := identifiers(s, i+1, anyIdentifier)
		if j < 0 {
			return v, false
		}
		i = j
	}
	if i != len(s) {
		return v, false
	}
	v.major, v.minor, v.patch = nums[0], nums[1], nums[2]
	return v, true
}

func compareUint(a, b uint64) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

// nextID splits the first identifier off a prerelease list.
func nextID(s string) (id, rest string) {
	for i := 0; i < len(s); i++ {
		if s[i] == '.' {
			return s[:i], s[i+1:]
		}
	}
	return s, ""
}

// compareIdentifiers orders numeric identifiers numerically and below
// alphanumeric ones, which compare as strings (ASCII, so byte order is
// JavaScript's UTF-16 order).
func compareIdentifiers(a, b string) int {
	an, bn := allDigits(a), allDigits(b)
	switch {
	case an && bn:
		x, _ := safeUint(a)
		y, _ := safeUint(b)
		return compareUint(x, y)
	case an:
		return -1
	case bn:
		return 1
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

// compareSemver is negative, zero or positive as a has lower, equal or
// higher precedence than b.
func compareSemver(a, b semVer) int {
	if c := compareUint(a.major, b.major); c != 0 {
		return c
	}
	if c := compareUint(a.minor, b.minor); c != 0 {
		return c
	}
	if c := compareUint(a.patch, b.patch); c != 0 {
		return c
	}
	if a.prerelease == "" || b.prerelease == "" {
		switch {
		case a.prerelease == b.prerelease:
			return 0
		case a.prerelease == "":
			return 1
		}
		return -1
	}
	x, y := a.prerelease, b.prerelease
	for {
		var ix, iy string
		ix, x = nextID(x)
		iy, y = nextID(y)
		if c := compareIdentifiers(ix, iy); c != 0 {
			return c
		}
		switch {
		case x == "" && y == "":
			return 0
		case x == "":
			return -1
		case y == "":
			return 1
		}
	}
}
