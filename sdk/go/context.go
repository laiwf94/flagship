package flagship

import (
	"sort"
	"strings"
)

// Contexts of one or several kinds, as in packages/core/src/context.ts.
//
// A flat Context, such as Context{"key": "user-42", "country": "de"}, is a
// context of kind "user". A multi-kind context names each kind it holds:
//
//	Context{
//		"kind":         "multi",
//		"user":         Context{"key": "user-42"},
//		"organization": Context{"key": "acme", "plan": "enterprise"},
//	}
//
// A context is multi-kind exactly when its "kind" is "multi" and it has no
// "key", so a flat context that sends an attribute named "kind" is read as
// it always was. The kinds' attributes may be Context or map[string]any.

// DefaultContextKind is the kind of a flat context, and the kind clauses,
// rollouts and segment lists read when they name none.
const DefaultContextKind = "user"

const (
	maxContextKinds      = 10
	maxContextKindLength = 64
)

// isContextKind: lower-case letters, digits, "_" and "-", starting with a
// letter, at most 64 bytes, and not "kind", "key" or "multi".
func isContextKind(s string) bool {
	if s == "" || len(s) > maxContextKindLength || s == "kind" || s == "key" || s == "multi" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'a' && c <= 'z':
		case i > 0 && (c >= '0' && c <= '9' || c == '_' || c == '-'):
		default:
			return false
		}
	}
	return true
}

func isMultiContext(ctx Context) bool {
	if k, ok := ctx["kind"].(string); !ok || k != "multi" {
		return false
	}
	_, hasKey := ctx["key"]
	return !hasKey
}

// asAttributes returns the attributes of one kind and its key, when v is an
// object with a non-empty string "key".
func asAttributes(v any) (Context, string, bool) {
	var m Context
	switch x := v.(type) {
	case Context:
		m = x
	case map[string]any:
		m = Context(x)
	default:
		return nil, "", false
	}
	key, ok := m["key"].(string)
	if !ok || key == "" {
		return nil, "", false
	}
	return m, key, true
}

// evalContext is a context checked once per evaluation.
type evalContext struct {
	ctx   Context
	multi bool
	// key is the user key of a flat context.
	key string
}

// readContext checks ctx as isEvaluableContext does in context.ts: a flat
// context with a non-empty string key, or a multi-kind context with 1 to 10
// kinds, each validly named and each with a non-empty string key.
func readContext(ctx Context) (evalContext, bool) {
	if !isMultiContext(ctx) {
		key, ok := ctx["key"].(string)
		return evalContext{ctx: ctx, key: key}, ok && key != ""
	}
	kinds := 0
	for name, v := range ctx {
		if name == "kind" {
			continue
		}
		if _, _, ok := asAttributes(v); !ok || !isContextKind(name) {
			return evalContext{}, false
		}
		kinds++
	}
	return evalContext{ctx: ctx, multi: true}, kinds >= 1 && kinds <= maxContextKinds
}

// of returns the attributes and key of one kind ("" is the default kind),
// and false when the context holds none of that kind.
func (e *evalContext) of(kind string) (Context, string, bool) {
	if kind == "" {
		kind = DefaultContextKind
	}
	if !e.multi {
		if kind != DefaultContextKind {
			return nil, "", false
		}
		return e.ctx, e.key, true
	}
	if kind == "kind" {
		return nil, "", false
	}
	return asAttributes(e.ctx[kind])
}

// CanonicalContextKey is the string exposure and conversion events identify
// ctx by, as canonicalContextKey in context.ts computes it: the user key of
// a flat context, or of a multi-kind context holding only a user; otherwise
// the kinds in sorted order, each as "kind:key" with "%" and ":" in the key
// escaped as %25 and %3A, joined by ":". It returns "" for a context that
// evaluation refuses.
func CanonicalContextKey(ctx Context) string {
	e, ok := readContext(ctx)
	if !ok {
		return ""
	}
	if !e.multi {
		return e.key
	}
	kinds := make([]string, 0, len(ctx)-1)
	for k := range ctx {
		if k != "kind" {
			kinds = append(kinds, k)
		}
	}
	sort.Strings(kinds)
	if len(kinds) == 1 && kinds[0] == DefaultContextKind {
		_, key, _ := e.of(DefaultContextKind)
		return key
	}
	var b strings.Builder
	escape := strings.NewReplacer("%", "%25", ":", "%3A")
	for i, k := range kinds {
		_, key, _ := e.of(k)
		if i > 0 {
			b.WriteByte(':')
		}
		b.WriteString(k)
		b.WriteByte(':')
		b.WriteString(escape.Replace(key))
	}
	return b.String()
}
