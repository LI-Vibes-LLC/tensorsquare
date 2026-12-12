package main

// The secret-assignment scanner: finds the values of quoted settings whose name says they hold a credential, in every
// quoting style and at every depth of JSON encoding. Mirrors apps/server/src/secretscan.ts (see there for the design);
// both run the shared corpus apps/server/test/fixtures/secret-corpus.json.
//
//  1. Layers: the text as it is, then decoded once, twice…, at most maxLayers times. Each decoding unwraps every
//     well-formed JSON string that holds an escape (decoded contents in its place, quotes removed) and decodes the
//     escapes outside strings; each byte keeps the span of the original it came from.
//  2. Sites: a secret word ending a name, closers (} ] ' " \), an operator (longest first), a gap (Unicode whitespace,
//     line continuations) read to its end, and optionally a type between; after a lone ":", a type and an "=" on the
//     same line mark an annotation, and the value is what follows the "=". Values in parentheses are read inside too.
//  3. Readings: every quoting style the value's start could open (see readings), all kept; the caller merges them.
//  4. Fail-closed: a reading with no closing delimiter takes the rest of the text.

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxLayers  = 6
	maxType    = 100
	maxContent = 512 // a shell word's joined contents are kept to this length: longer can't be a placeholder or a marker
)

var nameWord = regexp.MustCompile(`(?i)api[_-]?key|secret|passw(?:or)?d|token`)

// expandingPlaceholder is a variable reference in quoting that substitutes it: an environment-style (upper-case) name,
// braced or not, $env:, %NAME%, or reading a file ($(cat path), $(< path)). Defaults and commands are literals.
var expandingPlaceholder = regexp.MustCompile(`^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Z_][A-Z0-9_]*\}|\$env:[A-Za-z_][A-Za-z0-9_]*|%[A-Z_][A-Z0-9_]*%|\$\((?:cat` + ws + `+|<` + ws + `*)[\w./~-]{1,200}\))$`)

// ws is the whitespace placeholders may hold: JavaScript's \s and U+0085, written out (RE2's \s is ASCII only).
const ws = `[\t\n\v\f\r \x{85}\x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]`

// docPlaceholder is a template or document placeholder ({{ … }}, <your token>): one in any quoting.
var docPlaceholder = regexp.MustCompile(`^(?:\{\{` + ws + `*[\w.$\[\]-]+(?:` + ws + `*\|` + ws + `*[\w-]+)*` + ws + `*\}\}|<[A-Za-z][\w .-]{0,60}>)$`)

// templatePlaceholder is a template literal that is a single reference and nothing else.
var templatePlaceholder = regexp.MustCompile(`^\$\{[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,8}\}$`)

var wholeMarker = regexp.MustCompile(`^\[REDACTED:[\w-]+\]$`)

// quoting is how a quoting treats $NAME (see secretscan.ts Quoting).
type quoting int

const (
	expanding quoting = iota // shell and PowerShell double quotes, @"…"@
	literal                  // single quotes, $'…', @'…'@, raw and verbatim strings, joined shell words
	template                 // a JavaScript template literal
)

// quotedValue: a quoted setting's value is a credential unless it is wholly a placeholder (for its quoting) or a marker.
func quotedValue(v string, q quoting) bool {
	if v == "" || wholeMarker.MatchString(v) || docPlaceholder.MatchString(v) {
		return false
	}
	switch q {
	case expanding:
		return !expandingPlaceholder.MatchString(v)
	case template:
		return !templatePlaceholder.MatchString(v)
	}
	return true
}

type span struct{ start, end int }

type reading struct {
	span
	q quoting
	// content is the value as written when it isn't the span's text (a joined shell word, adjacent literals); hasContent
	// says so.
	content    string
	hasContent bool
	// after is where the literal ends (past its closer).
	after int
}

type layer struct {
	text     string
	from, to []int // original span of each byte (nil for the text as it is)
}

// decodeJSONEscape decodes the JSON escape at s[j] (a backslash), returning the decoded text and the escape's last index.
func decodeJSONEscape(s string, j int) (string, int, bool) {
	if j+1 >= len(s) {
		return "", 0, false
	}
	switch s[j+1] {
	case '"', '\\', '/':
		return string(s[j+1]), j + 1, true
	case 'n':
		return "\n", j + 1, true
	case 'r':
		return "\r", j + 1, true
	case 't':
		return "\t", j + 1, true
	case 'b':
		return "\b", j + 1, true
	case 'f':
		return "\f", j + 1, true
	case 'u':
		if j+6 <= len(s) {
			if v, err := strconv.ParseUint(s[j+2:j+6], 16, 32); err == nil {
				return string(rune(v)), j + 5, true
			}
		}
	}
	return "", 0, false
}

// decodeLayer is the text decoded once (see secretscan.ts decodeLayer), or nil if nothing changed. Linear: a malformed
// "string" leaves its quote as text and the scan goes on outside strings (there is no quote before where it failed).
func decodeLayer(prev layer) *layer {
	s := prev.text
	if strings.IndexByte(s, '\\') < 0 {
		return nil
	}
	mapFrom := func(k int) int {
		if prev.from != nil {
			return prev.from[k]
		}
		return k
	}
	mapTo := func(k int) int {
		if prev.to != nil {
			return prev.to[k]
		}
		return k + 1
	}
	var b strings.Builder
	from := make([]int, 0, len(s))
	to := make([]int, 0, len(s))
	// copyRun keeps s[a:z] as written.
	copyRun := func(a, z int) {
		if z <= a {
			return
		}
		b.WriteString(s[a:z])
		for k := a; k < z; k++ {
			from = append(from, mapFrom(k))
			to = append(to, mapTo(k))
		}
	}
	// put emits a decoded escape s[a..last].
	put := func(out string, a, last int) {
		b.WriteString(out)
		for range len(out) {
			from = append(from, mapFrom(a))
			to = append(to, mapTo(last))
		}
	}
	changed := false
	copied := 0
	for i := 0; i < len(s); {
		c := s[i]
		if c == '\\' {
			// An escape outside strings (an escaped quote is always taken here, so a quote reached below opens a string).
			ch, last, ok := decodeJSONEscape(s, i)
			if !ok {
				i++
				continue
			}
			copyRun(copied, i)
			put(ch, i, last)
			i, copied = last+1, last+1
			changed = true
			continue
		}
		if c != '"' {
			i++
			continue
		}
		j := i + 1
		ok, escaped := false, false
		for j < len(s) {
			d := s[j]
			if d == '"' {
				ok = true
				break
			}
			if d == '\n' || d == '\r' {
				break
			}
			if d == '\\' {
				_, last, valid := decodeJSONEscape(s, j)
				if !valid {
					break
				}
				escaped = true
				j = last + 1
				continue
			}
			j++
		}
		if !ok {
			i++ // not a string: the quote is text
			continue
		}
		if !escaped {
			i = j + 1 // a plain string: kept as written, quotes and all
			continue
		}
		copyRun(copied, i)
		run := i + 1
		for k := i + 1; k < j; {
			if s[k] != '\\' {
				k++
				continue
			}
			ch, last, _ := decodeJSONEscape(s, k)
			copyRun(run, k)
			put(ch, k, last)
			k, run = last+1, last+1
		}
		copyRun(run, j)
		i, copied = j+1, j+1
		changed = true
	}
	if !changed {
		return nil
	}
	copyRun(copied, len(s))
	return &layer{text: b.String(), from: from, to: to}
}

// gapSpaceAt is the width of the whitespace rune at i (0 if none): Unicode spaces, U+0085 and the BOM, the same set as
// the server's (JavaScript's \s and U+0085). Shell words still stop only at ASCII (shellStop).
func gapSpaceAt(s string, i int) int {
	if i >= len(s) || i < 0 {
		return 0
	}
	if c := s[i]; c < utf8.RuneSelf {
		if c == ' ' || (c >= '\t' && c <= '\r') {
			return 1
		}
		return 0
	}
	r, w := utf8.DecodeRuneInString(s[i:])
	if unicode.IsSpace(r) || r == 0xFEFF {
		return w
	}
	return 0
}

// lineBreakAt is the width of the line break at i (LF, CR, NEL, U+2028, U+2029), or 0.
func lineBreakAt(s string, i int) int {
	if i >= len(s) || i < 0 {
		return 0
	}
	if s[i] == '\n' || s[i] == '\r' {
		return 1
	}
	if s[i] < utf8.RuneSelf {
		return 0
	}
	if r, w := utf8.DecodeRuneInString(s[i:]); r == 0x85 || r == 0x2028 || r == 0x2029 {
		return w
	}
	return 0
}

// lineSpaceAt is gapSpaceAt for whitespace that isn't a line break.
func lineSpaceAt(s string, i int) int {
	if lineBreakAt(s, i) > 0 {
		return 0
	}
	return gapSpaceAt(s, i)
}

// skipScanGap is past whitespace, line breaks and line continuations, to its end.
func skipScanGap(s string, i int) int {
	for i < len(s) {
		if w := gapSpaceAt(s, i); w > 0 {
			i += w
		} else if w := continuationAt(s, i); w > 0 {
			i += w
		} else {
			break
		}
	}
	return i
}

// operators, longest first.
var operators = []string{"!==", "===", "&&=", "??=", "||=", "+=", ".=", "|=", "?=", "==", "!=", ":=", "=>", "=", ":"}

// operatorEnd is past an assignment or comparison operator at i, or -1 (a lone : only, not ::).
func operatorEnd(s string, i int) int {
	if i >= len(s) {
		return -1
	}
	for _, op := range operators {
		if !strings.HasPrefix(s[i:], op) {
			continue
		}
		if op == ":" && i+1 < len(s) && s[i+1] == ':' {
			return -1
		}
		return i + len(op)
	}
	return -1
}

var typeStart = regexp.MustCompile(`^[A-Za-z_*\[(]`)

// skipType is past a type (string, Optional[str], Map<K, V>, *T), bounded, on one line; i itself if there is none.
func skipType(s string, i int) int {
	if i >= len(s) || !typeStart.MatchString(s[i:i+1]) {
		return i
	}
	stop := min(len(s), i+maxType)
	j := i
	for j < stop && strings.IndexByte("_.<>[]|?,* ()", s[j]) >= 0 || j < stop && isWordByte(s[j]) {
		j++
	}
	return j
}

// readQuoted reads a value from the opening delimiter at open to its closer, one way (see secretscan.ts readQuoted);
// with no closer before limit, everything up to it.
func readQuoted(s string, open int, q byte, bs, doubled, tick bool, kind quoting, limit int) reading {
	start := open + 1
	for i := start; i < limit; {
		c := s[i]
		if (bs && c == '\\') || (tick && c == '`') {
			i += 2
			continue
		}
		if c == q {
			if doubled && i+1 < len(s) && s[i+1] == q {
				i += 2
				continue
			}
			return reading{span: span{start, i}, q: kind, after: i + 1}
		}
		i++
	}
	return reading{span: span{min(start, limit), limit}, q: kind, after: limit}
}

// readTriple reads a value in three quotes (double or single), backslash escapes read; fail-closed as readQuoted.
func readTriple(s string, open int, q byte, limit int) reading {
	start := open + 3
	for i := start; i < limit; {
		if s[i] == '\\' {
			i += 2
			continue
		}
		if s[i] == q && i+2 < len(s) && s[i+1] == q && s[i+2] == q {
			return reading{span: span{start, i}, q: literal, after: i + 3}
		}
		i++
	}
	return reading{span: span{min(start, limit), max(start, limit)}, q: literal, after: limit}
}

// strFrame is a string in readInterpolated's stack (see secretscan.ts StrFrame): opener, quote, style ('t' template,
// 'b' brace), doubled quotes, triple quotes, raw closer and brace count, and its expressions' language ('j' 'c' 'p').
type strFrame struct {
	open    int
	q       byte
	style   byte
	doubled bool
	triple  bool
	closer  string
	braces  int
	lang    byte
}

// frame is one level of readInterpolated's stack: a string, or an expression (brace depth, closing brace count, last
// significant character).
type frame struct {
	str    bool
	s      strFrame
	depth  int
	braces int
	lang   byte
	prev   byte   // last significant character (0 at the start; ')' after a literal or regex: an operand)
	word   string // last word token
	before string // the word token before it (for await (…): await after for)
	prop   bool   // the word followed a . or $ (a property, never a keyword)
	at     int    // index after the last significant character
	parens []bool // open parentheses: whether each opened a control statement's header (if, while, for, with)
}

// copied is a frame for the other reading of an ambiguous / (its own parentheses).
func (f frame) copied() frame {
	f.parens = append([]bool(nil), f.parens...)
	return f
}

// controlKeywords: keywords whose parenthesised header a statement (and so possibly a regex) follows.
var controlKeywords = map[string]bool{"if": true, "while": true, "for": true, "with": true}

// significant records a significant character c at i in an expression frame: its last character and word token.
func (f *frame) significant(c byte, i int) {
	// x++ / x--: the operator ends an operand, so a / after it divides.
	if (c == '+' || c == '-') && f.prev == c && f.at == i {
		c = ')'
	}
	if isIdentByte(c) {
		if isIdentByte(f.prev) && f.at == i {
			if len(f.word) < 16 {
				f.word += string(c)
			} else {
				f.word = f.word[:15] + "~"
			}
		} else {
			// The word before counts only when it is the significant token just before this one and not a property.
			f.before = ""
			if isIdentByte(f.prev) && !f.prop {
				f.before = f.word
			}
			f.word = string(c)
			f.prop = f.prev == '.'
		}
	}
	f.prev = c
	f.at = i + 1
}

// interpKey is a string frame's identity in layerContext.interpEnd.
type interpKey struct {
	open           int
	style          byte
	doubled, tripl bool
	closer         int
}

func keyOf(f strFrame) interpKey {
	return interpKey{f.open, f.style, f.doubled, f.triple, len(f.closer)}
}

// frameOf is the frame an interpolated literal opens (lang: the language around it, for literals that don't say).
func frameOf(lit stringLiteral, lang byte) strFrame {
	f := strFrame{open: lit.open, q: lit.q, style: lit.interp, doubled: lit.mode == modeDoubled, triple: lit.mode == modeTriple, braces: max(lit.braces, 1), lang: lang}
	if lit.mode == modeCloser {
		f.closer = lit.closer
	}
	if lit.q == '`' {
		f.lang = 'j'
	} else if lit.lang != 0 {
		f.lang = lit.lang
	}
	return f
}

// frameWidth is the length of a string frame's closer.
func frameWidth(f strFrame) int {
	switch {
	case f.closer != "":
		return len(f.closer)
	case f.triple:
		return 3
	}
	return 1
}

// regexAfter: characters after which a / in JavaScript starts a regex literal rather than dividing (/ itself: a division's).
const regexAfter = "(,=:[!&|?{;+-*%<>~^/"

// regexKeywords: keywords after which a / in JavaScript starts a regex literal, never names. (Not of, await, yield or
// let: each is an ordinary name somewhere; a / after one is read both ways, as after any name.)
var regexKeywords = map[string]bool{"return": true, "typeof": true, "instanceof": true, "in": true, "new": true, "delete": true, "void": true, "throw": true, "case": true, "do": true, "else": true}

// Slash readings (see secretscan.ts slashStarts).
const (
	slashDivide = iota
	slashRegex
	slashEither
)

// slashStarts is what a / in a JavaScript expression starts, by the significant token before it: a regex, a division, or
// either (after a name, a closing brace, ! or >), which readInterpolated reads both ways (see secretscan.ts).
func slashStarts(e *frame) int {
	switch {
	case e.prev == '}' || e.prev == '!' || e.prev == '>': // ! is not or a non-null assertion; > compares, ends => or closes TypeScript type arguments
		return slashEither
	case e.prev == 0 || strings.IndexByte(regexAfter, e.prev) >= 0:
		return slashRegex
	case !isIdentByte(e.prev) || e.prop || (e.word != "" && e.word[0] >= '0' && e.word[0] <= '9'):
		return slashDivide
	case regexKeywords[e.word]:
		return slashRegex
	}
	return slashEither
}

// forkLimit: ambiguous slashes read both ways per layer; past them, fail-closed.
const forkLimit = 32

// isIdentByte: a byte of a JavaScript identifier, as far as telling keywords apart goes (see secretscan.ts isIdent):
// letters, digits, _ and $, the # of a private name, a Unicode escape (recorded as \), and any non-ASCII byte (UTF-8 of
// Unicode letters).
func isIdentByte(c byte) bool { return isWordByte(c) || c == '$' || c == '#' || c == '\\' || c >= 0x80 }

// regexEnd is the end of a JavaScript regex literal opened at i (escapes and [classes] read): its closing /, -1 if it
// doesn't close on its line, or -2 when the layer's regex budget is spent (see secretscan.ts).
func regexEnd(s string, i, limit int, ctx *layerContext) int {
	if ctx.regexWork > 4*len(s)+4096 {
		return -2
	}
	inClass := false
	j := i + 1
	defer func() { ctx.regexWork += j - i }()
	for ; j < limit; j++ {
		c := s[j]
		switch {
		case c == '\\':
			j++
		case c == '[':
			inClass = true
		case c == ']':
			inClass = false
		case c == '/' && !inClass:
			return j
		case lineEndAt(s, j, 'j') > 0:
			return -1
		}
	}
	return -1
}

// lineEndAt is the width of a line end at i as lang ends lines (JavaScript LF CR U+2028 U+2029; Python LF CR; C# also
// NEL), or 0.
func lineEndAt(s string, i int, lang byte) int {
	if i >= len(s) {
		return 0
	}
	if s[i] == '\n' || s[i] == '\r' {
		return 1
	}
	if lang == 'p' || s[i] < utf8.RuneSelf {
		return 0
	}
	r, w := utf8.DecodeRuneInString(s[i:])
	if r == 0x2028 || r == 0x2029 || (lang == 'c' && r == 0x85) {
		return w
	}
	return 0
}

// readInterpolated reads a string with interpolations whole (see secretscan.ts readInterpolated).
func readInterpolated(s string, lit stringLiteral, ctx *layerContext, limit int) reading {
	outer := frameOf(lit, 'p')
	width := frameWidth(outer)
	start := lit.start
	done := func(end int) reading {
		if end >= limit {
			return reading{span: span{min(start, limit), limit}, q: lit.kind, after: limit}
		}
		return reading{span: span{start, end}, q: lit.kind, after: end + width}
	}
	if k, ok := ctx.interpEnd[keyOf(outer)]; ok {
		return done(k)
	}
	return done(interpRun(s, ctx, limit, nil, frame{str: true, s: outer}, start))
}

// endAt records where a string frame ends: the furthest any reading found.
func endAt(ctx *layerContext, f strFrame, i int) {
	if k, ok := ctx.interpEnd[keyOf(f)]; !ok || i > k {
		ctx.interpEnd[keyOf(f)] = i
	}
}

// interpRun is readInterpolated's reader from a state (the frames below top, and top) at i: where the outer string (the
// bottom of the stack) closes, or limit. At an ambiguous / the division is read by a call of its own on a copy of the
// state, the regex here, and the further end returned (see secretscan.ts interpRun).
func interpRun(s string, ctx *layerContext, limit int, stack []frame, top frame, i int) int {
	further := -1
	at := func(k int) byte {
		if k < len(s) {
			return s[k]
		}
		return 0
	}
	for i < limit {
		c := s[i]
		if top.str {
			f := top.s
			closes := false
			if f.closer != "" && c == '"' {
				// A raw string's quote run, measured once: shorter than the closer, it's all content.
				run := 1
				for at(i+run) == '"' {
					run++
				}
				if run < len(f.closer) {
					i += run
					continue
				}
				closes = true
			} else if f.closer == "" {
				closes = c == f.q && !(f.doubled && at(i+1) == f.q) && (!f.triple || (at(i+1) == f.q && at(i+2) == f.q))
			}
			switch {
			case closes:
				endAt(ctx, f, i)
				if len(stack) == 0 {
					return max(further, i)
				}
				top, stack = stack[len(stack)-1], stack[:len(stack)-1]
				i += frameWidth(f)
			case f.closer == "" && !f.doubled && c == '\\':
				if f.lang == 'p' && f.style == 'b' && at(i+1) == '{' {
					i++ // Python: \{ still interpolates
				} else {
					i += 2
				}
			case f.doubled && c == f.q:
				i += 2
			case f.style == 't' && c == '$' && at(i+1) == '{':
				stack = append(stack, top)
				top = frame{braces: 1, lang: f.lang, at: -1}
				i += 2
			case f.style == 'b' && c == '{':
				run := 1
				for at(i+run) == '{' {
					run++
				}
				// One brace opens an expression ({{ is a literal one); in a raw string, braces of them do.
				opens := run%2 == 1
				braces := 1
				if f.closer != "" {
					opens, braces = run >= f.braces, f.braces
				}
				if opens {
					stack = append(stack, top)
					top = frame{braces: braces, lang: f.lang, at: -1}
				}
				i += run
			default:
				i++
			}
			continue
		}
		if gapSpaceAt(s, i) > 0 {
			i += gapSpaceAt(s, i)
			continue
		}
		switch {
		case top.lang != 'p' && c == '/' && at(i+1) == '*':
			if k := ctx.closerAt("*/", i+2); k == -1 {
				i = limit
			} else {
				i = k + 2
			}
			continue
		case (top.lang != 'p' && c == '/' && at(i+1) == '/') || (top.lang == 'p' && c == '#'):
			i = ctx.lineEnd(i, top.lang)
			continue
		case top.lang == 'j' && c == '/' && slashStarts(&top) != slashDivide:
			slash := slashStarts(&top)
			k := regexEnd(s, i, limit, ctx)
			if k == -2 || (k != -1 && slash == slashEither && ctx.forks >= forkLimit) {
				// The regex budget, or the ways to read ambiguous slashes, spent: unclosed from here (and every open frame
				// recorded so, below).
				i = limit
				continue
			}
			if k != -1 {
				if slash == slashEither {
					// A division too: read on from here on a copy of the state.
					ctx.forks++
					copies := make([]frame, len(stack))
					for n, f := range stack {
						copies[n] = f.copied()
					}
					other := top.copied()
					other.significant(c, i)
					further = max(further, interpRun(s, ctx, limit, copies, other, i+1))
				}
				top.significant(')', k)
				i = k + 1
				continue
			}
		}
		if top.lang == 'j' && c == '\\' && at(i+1) == 'u' {
			// A Unicode escape inside an identifier (\u{24}return, \u0024return): part of the word, braces and all.
			// \u{…} takes every hex digit (leading zeros too) and its closing brace; \uXXXX four.
			end := i + 6
			if at(i+2) == '{' {
				end = i + 3
				for end < limit && strings.IndexByte("0123456789abcdefABCDEF", s[end]) >= 0 {
					end++
				}
				if at(end) == '}' {
					end++
				}
			}
			top.significant('\\', i)
			end = min(end, limit)
			top.at = end
			i = end
			continue
		}
		if c == '{' {
			top.depth++
			top.significant(c, i)
			i++
			continue
		}
		if c == '}' {
			switch {
			case top.depth > 0:
				top.depth--
				// A block's }, a function expression's or an object's: which, slashStarts doesn't guess.
				top.significant('}', i)
				i++
			default:
				// The run of closing braces, measured once: as many as the string needs close the expression.
				run := 1
				for run < top.braces && at(i+run) == '}' {
					run++
				}
				if run >= top.braces {
					top, stack = stack[len(stack)-1], stack[:len(stack)-1]
				}
				i += run
			}
			continue
		}
		if c == '(' {
			top.parens = append(top.parens, isIdentByte(top.prev) && !top.prop && (controlKeywords[top.word] || (top.word == "await" && top.before == "for")))
			top.significant(c, i)
			i++
			continue
		}
		if c == ')' {
			// The end of a control statement's header is followed by a statement, where a regex can start.
			control := false
			if n := len(top.parens); n > 0 {
				control, top.parens = top.parens[n-1], top.parens[:n-1]
			}
			if control {
				top.significant(';', i)
			} else {
				top.significant(')', i)
			}
			i++
			continue
		}
		// A nested literal: quotes in every language, backticks in JavaScript, C#'s $ and @ forms, Python's prefixes.
		opens := c == '"' || c == '\'' || (c == '`' && top.lang == 'j') || (top.lang == 'c' && (c == '$' || c == '@')) ||
			(top.lang == 'p' && isWordByte(c) && (i == 0 || !isWordByte(s[i-1])))
		if opens {
			inner, ok := literalAt(s, i)
			if !ok && (c == '$' || c == '@') {
				// Not a C# literal: past the whole $/@ run at once (literalAt read it all).
				for i < len(s) && (s[i] == '$' || s[i] == '@') {
					i++
				}
				top.significant(')', i-1)
				continue
			}
			if ok {
				top.significant(')', i)
				if inner.interp != 0 {
					f := frameOf(inner, top.lang)
					if k, ok := ctx.interpEnd[keyOf(f)]; ok {
						if k >= len(s) {
							i = limit
						} else {
							i = k + frameWidth(f)
						}
					} else {
						stack = append(stack, top)
						top = frame{str: true, s: f}
						i = inner.start
					}
				} else {
					var r reading
					if inner.mode == modePlain {
						r = readQuoted(s, inner.open, inner.q, true, false, false, literal, limit)
					} else {
						r = readLiteral(s, inner, ctx, limit)
					}
					if r.end >= limit {
						i = limit
					} else {
						i = r.after
					}
				}
				continue
			}
		}
		top.significant(c, i)
		i++
	}
	// Unclosed: when the look reached the text's end, every string still open stays unclosed.
	if limit == len(s) {
		for _, f := range append(stack, top) {
			if f.str {
				endAt(ctx, f.s, len(s))
			}
		}
	}
	return max(further, limit)
}

// shellStop ends a shell word outside quotes (ASCII whitespace and control characters, and , } ]).
func shellStop(c byte) bool { return strings.IndexByte(" \t\r\n\f\v;&|()<>,}]", c) >= 0 }

// quoteCloses is, for each index inside a quoted string, the index of its closing quote; -1 elsewhere. Strings are read
// the way a shell reads them, which also reads JSON's (see secretscan.ts quoteCloses).
func quoteCloses(s string) []int {
	a := make([]int, len(s))
	for k := range a {
		a[k] = -1
	}
	for i := 0; i < len(s); {
		c := s[i]
		if c == '\\' {
			i += 2
			continue
		}
		ansi := c == '$' && i+1 < len(s) && s[i+1] == '\''
		if c != '"' && c != '\'' && !ansi {
			i++
			continue
		}
		open := i
		if ansi {
			open = i + 1
		}
		q := s[open]
		bs := q == '"' || ansi
		j := open + 1
		for j < len(s) && s[j] != q {
			if bs && s[j] == '\\' {
				j += 2
			} else {
				j++
			}
		}
		if j >= len(s) {
			i = open + 1
			continue
		}
		for k := open + 1; k < j; k++ {
			a[k] = j
		}
		i = j + 1
	}
	return a
}

// overflow stands for joined contents that went past maxContent: it can't pass as a placeholder or a marker.
const overflow = "\x00"

// joined accumulates a value's joined contents, up to maxContent.
type joined struct {
	b    strings.Builder
	over bool
}

func (c *joined) add(t string) {
	if c.over {
		return
	}
	if c.b.Len()+len(t) > maxContent {
		c.over = true
		return
	}
	c.b.WriteString(t)
}

func (c *joined) value(ifEmpty string) string {
	if c.over {
		return overflow
	}
	if c.b.Len() == 0 {
		return ifEmpty
	}
	return c.b.String()
}

func (c *joined) empty() bool { return !c.over && c.b.Len() == 0 }

// rawIndex is where raw closers and comment ends are in a layer, indexed once so each search is a binary search (see
// secretscan.ts CloserIndex).
type rawIndex struct {
	comments []int
	ps       []int // PowerShell block comment ends (#>)
	hashes   map[int][]int
	quotes   map[int][]int
	cpp      map[string][]int
}

var cppDelimiterStop = `()\ ` + "\t\r\n\f\v\""

func newRawIndex(s string) *rawIndex {
	x := &rawIndex{hashes: map[int][]int{}, quotes: map[int][]int{}, cpp: map[string][]int{}}
	for p := 0; ; {
		k := strings.Index(s[p:], "*/")
		if k < 0 {
			break
		}
		x.comments = append(x.comments, p+k)
		p += k + 1
	}
	for p := 0; ; {
		k := strings.Index(s[p:], "#>")
		if k < 0 {
			break
		}
		x.ps = append(x.ps, p+k)
		p += k + 1
	}
	for p := 0; p < len(s); p++ {
		if s[p] != '"' {
			continue
		}
		h := 0
		for p+1+h < len(s) && s[p+1+h] == '#' {
			h++
		}
		for n := 1; n <= h; n++ {
			x.hashes[n] = append(x.hashes[n], p)
		}
		if p == 0 || s[p-1] != '"' {
			n := 1
			for p+n < len(s) && s[p+n] == '"' {
				n++
			}
			for m := 3; m <= n; m++ {
				x.quotes[m] = append(x.quotes[m], p)
			}
		}
		for b := p - 1; b >= 0 && b >= p-17; b-- {
			if s[b] == ')' {
				d := s[b+1 : p]
				x.cpp[d] = append(x.cpp[d], b)
				break
			}
			if strings.IndexByte(cppDelimiterStop, s[b]) >= 0 {
				break
			}
		}
	}
	return x
}

// firstFrom is the first entry of a sorted list at or after from, or -1.
func firstFrom(list []int, from int) int {
	k := sort.SearchInts(list, from)
	if k < len(list) {
		return list[k]
	}
	return -1
}

var hashCloser = regexp.MustCompile(`^"#+$`)
var quoteCloser = regexp.MustCompile(`^"{3,}$`)

// at is the next closer at or after from (one of the indexed kinds), or -1.
func (x *rawIndex) at(closer string, from int) int {
	switch {
	case closer == "*/":
		return firstFrom(x.comments, from)
	case closer == "#>":
		return firstFrom(x.ps, from)
	case strings.HasPrefix(closer, ")"):
		return firstFrom(x.cpp[closer[1:len(closer)-1]], from)
	case hashCloser.MatchString(closer):
		return firstFrom(x.hashes[len(closer)-1], from)
	case quoteCloser.MatchString(closer):
		return firstFrom(x.quotes[len(closer)], from)
	}
	return -1
}

// gapEnd is where a gap walk from a position ends, and whether it crossed a line break.
type gapEnd struct {
	k     int
	broke bool
}

// layerContext is per-layer state the readings share, so the scan stays linear (see secretscan.ts LayerContext).
type layerContext struct {
	s         string
	memo      map[byte][]int
	closes    []int // quoteCloses, built on first use
	raw       *rawIndex
	nextBreak []int
	regexWork int            // characters regexEnd has scanned in this layer (its budget)
	yamlWork  int            // characters yamlBlock has scanned in this layer (its budget)
	indents   []int32        // each position's line indentation (indentAt), built on first use
	forks     int            // ambiguous slashes read both ways in this layer (forkLimit)
	lineEnds  map[byte][]int // per language (lineEnd)
	gaps      [3]map[int]gapEnd
	seen      map[int]bool      // literals adjacent-literal chains have read
	interpEnd map[interpKey]int // where each interpolated string, and each string inside one, ends (len(s): never)
	wordEnd   map[int]int       // each segment opener a shell word took, and where that word ended
	runStart  int               // the last unquoted run a shell word read
	runEnd    int
}

func (ctx *layerContext) closers(q byte) []int {
	if a, ok := ctx.memo[q]; ok {
		return a
	}
	a := closerIndex(ctx.s, q)
	ctx.memo[q] = a
	return a
}

func (ctx *layerContext) outer(v int) int {
	if ctx.closes == nil {
		ctx.closes = quoteCloses(ctx.s)
	}
	if v < len(ctx.closes) {
		return ctx.closes[v]
	}
	return -1
}

// lineEnd is the next line end at or after i as lang ends lines (lineEndAt), or the text's end.
func (ctx *layerContext) lineEnd(i int, lang byte) int {
	if ctx.lineEnds == nil {
		ctx.lineEnds = map[byte][]int{}
	}
	ends, ok := ctx.lineEnds[lang]
	if !ok {
		ends = nextIndexOf(ctx.s, func(k int) bool { return lineEndAt(ctx.s, k, lang) > 0 })
		ctx.lineEnds[lang] = ends
	}
	if i >= len(ctx.s) {
		return len(ctx.s)
	}
	if b := ends[i]; b != -1 {
		return b
	}
	return len(ctx.s)
}

func (ctx *layerContext) closerAt(closer string, from int) int {
	if ctx.raw == nil {
		ctx.raw = newRawIndex(ctx.s)
	}
	return ctx.raw.at(closer, from)
}

// gap is past whitespace, line breaks, continuations, block comments and (lines 1: //; 2: # and //) line comments from
// k, and whether a line break was crossed. Memoised: each position is walked once per kind.
func (ctx *layerContext) gap(k int, lines int) gapEnd {
	s := ctx.s
	if ctx.gaps[lines] == nil {
		ctx.gaps[lines] = map[int]gapEnd{}
	}
	memo := ctx.gaps[lines]
	var walked []int
	var breaks []bool
	p := k
	var res gapEnd
	for {
		if m, ok := memo[p]; ok {
			res = m
			break
		}
		next := -1
		isBreak := false
		switch {
		case p >= len(s):
		case gapSpaceAt(s, p) > 0:
			next = p + gapSpaceAt(s, p)
			isBreak = lineBreakAt(s, p) > 0
		case continuationAt(s, p) > 0:
			next = p + continuationAt(s, p)
		case s[p] == '/' && p+1 < len(s) && s[p+1] == '*':
			if e := ctx.closerAt("*/", p+2); e != -1 {
				next = e + 2
			}
		case s[p] == '<' && p+1 < len(s) && s[p+1] == '#':
			// A PowerShell block comment (<# … #>), anywhere a gap is (see secretscan.ts).
			if e := ctx.closerAt("#>", p+2); e != -1 {
				next = e + 2
			}
		case (lines >= 1 && s[p] == '/' && p+1 < len(s) && s[p+1] == '/') || (lines == 2 && s[p] == '#'):
			if ctx.nextBreak == nil {
				ctx.nextBreak = nextIndexOf(s, func(i int) bool { return lineBreakAt(s, i) > 0 })
			}
			next = ctx.nextBreak[p]
			if next == -1 {
				next = len(s)
			}
		}
		if next == -1 {
			res = gapEnd{p, false}
			break
		}
		walked = append(walked, p)
		breaks = append(breaks, isBreak)
		p = next
	}
	broke := res.broke
	for w := len(walked) - 1; w >= 0; w-- {
		broke = broke || breaks[w]
		memo[walked[w]] = gapEnd{res.k, broke}
	}
	if len(walked) > 0 {
		return memo[k]
	}
	return res
}

// readShellWord is the whole shell word from v when segments run together (see secretscan.ts readShellWord).
func readShellWord(s string, v int, ctx *layerContext) (reading, bool) {
	i := v
	segments := 0
	var content joined
	outer := ctx.outer(v)
	var openers []int
	done := func(end int, unclosed bool) (reading, bool) {
		if segments < 2 && !(unclosed && !content.empty()) {
			return reading{}, false
		}
		for _, o := range openers {
			ctx.wordEnd[o] = end
		}
		return reading{span: span{v, end}, q: literal, content: content.value("x"), hasContent: true, after: end}, true
	}
	for i < len(s) && !shellStop(s[i]) {
		c := s[i]
		if c == '\'' || c == '"' || (c == '$' && i+1 < len(s) && s[i+1] == '\'') {
			open := i
			if c == '$' {
				open = i + 1
			}
			if open == outer && (open+1 >= len(s) || shellStop(s[open+1]) || s[open+1] == ':') {
				break
			}
			if end, ok := ctx.wordEnd[open]; ok {
				// An earlier word read on from here: its reading holds the rest.
				segments += 2
				content.add("x")
				return done(end, false)
			}
			openers = append(openers, open)
			q := s[open]
			bs := q == '"' || c == '$'
			j := open + 1
			for ; j < len(s); j++ {
				if bs && s[j] == '\\' {
					if j+1 < len(s) {
						content.add(s[j+1 : j+2])
					}
					j++
					continue
				}
				if s[j] == q {
					break
				}
				content.add(s[j : j+1])
			}
			segments++
			if j >= len(s) {
				return done(len(s), true)
			}
			i = j + 1
			continue
		}
		// An unquoted run (a backslash escapes the next byte).
		segments++
		if i >= ctx.runStart && i < ctx.runEnd {
			content.add("x")
			i = ctx.runEnd
			continue
		}
		runStart := i
		for i < len(s) && !shellStop(s[i]) && s[i] != '\'' && s[i] != '"' && !(s[i] == '$' && i+1 < len(s) && s[i+1] == '\'') {
			if s[i] == '\\' && i+1 < len(s) {
				i++
			}
			content.add(s[i : i+1])
			i++
		}
		ctx.runStart, ctx.runEnd = runStart, min(i, len(s))
	}
	return done(min(i, len(s)), false)
}

// literal modes: how a stringLiteral is read (see secretscan.ts Literal).
const (
	modePlain   = iota // unprefixed "…" or '…': backslash and PowerShell readings, the longer kept
	modeBS             // backslash escapes
	modeDoubled        // a doubled quote is one
	modeTriple         // three quotes, backslash escapes
	modeCloser         // to its own closer, no escapes
	modeHere           // a PowerShell here-string from the line break at nl
)

// stringLiteral is a string literal (see secretscan.ts Literal).
type stringLiteral struct {
	open, start    int
	q              byte
	mode           int
	closer         string
	fallbackTriple bool
	nl             int
	interp         byte // 't' template, 'b' brace, 0 none
	lang           byte // an interpolated string's expression language: 'j' JavaScript, 'c' C#, 'p' Python
	braces         int  // how many braces open an expression in a C# interpolated raw string (its count of $)
	raw            bool
	kind           quoting
}

// literalStart: prefixes (Python r f b u, C/C++ u8 u U L R, Rust b r c and r#…#, up to 255 hashes), two at most, then
// a quote.
var literalStart = regexp.MustCompile(`^((?:u8|[rRbBuUfFLcC]){0,2})(#{0,255})(["'])`)

var rawDelimiter = regexp.MustCompile(`^[^()\\ \t\r\n\f\v"]{0,16}\(`)

// hereBreak is the line break a here-string opener's quote at q is followed by (after spaces and a CR), or -1.
func hereBreak(s string, q int) int {
	j := q + 1
	for j < len(s) && (s[j] == ' ' || s[j] == '\t') {
		j++
	}
	if j < len(s) && s[j] == '\r' {
		j++
	}
	if j < len(s) && s[j] == '\n' {
		return j
	}
	return -1
}

// literalAt is the string literal at i (see secretscan.ts literalAt).
func literalAt(s string, i int) (stringLiteral, bool) {
	if i >= len(s) {
		return stringLiteral{}, false
	}
	c := s[i]
	if c == '`' {
		return stringLiteral{open: i, start: i + 1, q: '`', mode: modeBS, closer: "`", interp: 't', kind: template}, true
	}
	if c == '$' && i+1 < len(s) && s[i+1] == '\'' {
		return stringLiteral{open: i + 1, start: i + 2, q: '\'', mode: modeBS, closer: "'", kind: literal}, true
	}
	if c == '$' || c == '@' {
		j := i
		d1, d2 := 0, 0
		for j < len(s) && s[j] == '$' {
			j++
			d1++
		}
		at := j < len(s) && s[j] == '@'
		if at {
			j++
		}
		for j < len(s) && s[j] == '$' {
			j++
			d2++
		}
		if (at && d1 > 0 && d2 > 0) || j >= len(s) || (s[j] != '"' && s[j] != '\'') {
			return stringLiteral{}, false
		}
		q := s[j]
		if at && d1 == 0 && d2 == 0 {
			if nl := hereBreak(s, j); nl != -1 {
				kind := literal
				if q == '"' {
					kind = expanding
				}
				return stringLiteral{open: j, start: nl + 1, q: q, mode: modeHere, closer: "\n" + string(q) + "@", nl: nl, raw: q == '\'', kind: kind}, true
			}
		}
		if q != '"' {
			return stringLiteral{}, false
		}
		if at {
			lit := stringLiteral{open: j, start: j + 1, q: q, mode: modeDoubled, closer: `"`, raw: true, kind: literal}
			if d1 > 0 || d2 > 0 {
				lit.interp, lit.lang = 'b', 'c'
			}
			return lit, true
		}
		n := 0
		for j+n < len(s) && s[j+n] == '"' {
			n++
		}
		if n >= 3 {
			return stringLiteral{open: j, start: j + n, q: q, mode: modeCloser, closer: strings.Repeat(`"`, n), interp: 'b', lang: 'c', braces: d1, raw: true, kind: literal}, true
		}
		return stringLiteral{open: j, start: j + 1, q: q, mode: modeBS, closer: `"`, interp: 'b', lang: 'c', kind: literal}, true
	}
	if strings.IndexByte(`"'rRbBuUfFLcC`, c) < 0 {
		return stringLiteral{}, false
	}
	m := literalStart.FindStringSubmatch(s[i:min(len(s), i+262)])
	if m == nil {
		return stringLiteral{}, false
	}
	pre, hashes, q := m[1], m[2], m[3][0]
	open := i + len(pre) + len(hashes)
	raw := strings.ContainsAny(pre, "rR")
	kind := expanding
	if pre != "" || q == '\'' {
		kind = literal
	}
	var interp, lang byte
	if strings.ContainsAny(pre, "fF") {
		interp, lang = 'b', 'p'
	}
	if hashes != "" {
		if raw && q == '"' {
			return stringLiteral{open: open, start: open + 1, q: q, mode: modeCloser, closer: string(q) + hashes, raw: raw, kind: kind}, true
		}
		return stringLiteral{}, false
	}
	if q == '"' && strings.HasSuffix(pre, "R") {
		if d := rawDelimiter.FindString(s[min(len(s), open+1):min(len(s), open+19)]); d != "" {
			return stringLiteral{open: open, start: open + 1 + len(d), q: q, mode: modeCloser, closer: ")" + d[:len(d)-1] + `"`, raw: raw, kind: kind}, true
		}
	}
	if open+2 < len(s) && s[open+1] == q && s[open+2] == q {
		n := 3
		for pre == "" && q == '"' && open+n < len(s) && s[open+n] == q {
			n++
		}
		if n > 3 {
			return stringLiteral{open: open, start: open + n, q: q, mode: modeCloser, closer: strings.Repeat(`"`, n), fallbackTriple: true, raw: true, kind: literal}, true
		}
		return stringLiteral{open: open, start: open + 3, q: q, mode: modeTriple, closer: strings.Repeat(string(q), 3), interp: interp, lang: lang, raw: raw, kind: literal}, true
	}
	mode := modePlain
	if pre != "" {
		mode = modeBS
	}
	return stringLiteral{open: open, start: open + 1, q: q, mode: mode, closer: string(q), interp: interp, lang: lang, raw: raw, kind: kind}, true
}

// readLiteral reads a literal its own way; limit bounds the look (fail-closed to it).
func readLiteral(s string, lit stringLiteral, ctx *layerContext, limit int) reading {
	if lit.interp != 0 {
		r := readInterpolated(s, lit, ctx, limit)
		if lit.q == '`' && r.end >= limit {
			// An unclosed template whose backticks close as a Go raw string (no escapes): it is one.
			if g := readQuoted(s, lit.open, '`', false, false, false, literal, limit); g.end < limit && !strings.Contains(s[g.start:g.end], "${") {
				return g
			}
		}
		return r
	}
	switch lit.mode {
	case modeCloser:
		if k := ctx.closerAt(lit.closer, lit.start); k != -1 && k+len(lit.closer) <= limit {
			return reading{span: span{lit.start, k}, q: lit.kind, after: k + len(lit.closer)}
		}
		if lit.fallbackTriple {
			return readTriple(s, lit.open, lit.q, limit)
		}
		return reading{span: span{min(lit.start, limit), limit}, q: lit.kind, after: limit}
	case modeHere:
		// The opener's own line break may close it at once (an empty here-string): the closer search starts there.
		k := ctx.closers(lit.q)[lit.nl]
		if k == -1 || k+3 > limit {
			return reading{span: span{min(lit.start, limit), limit}, q: lit.kind, after: limit}
		}
		end := k
		if k > lit.start && s[k-1] == '\r' {
			end = k - 1
		}
		return reading{span: span{lit.start, max(end, lit.start)}, q: lit.kind, after: k + 3}
	case modeTriple:
		return readTriple(s, lit.open, lit.q, limit)
	case modeDoubled:
		return readQuoted(s, lit.open, lit.q, false, true, false, lit.kind, limit)
	case modePlain:
		a := readQuoted(s, lit.open, lit.q, true, false, false, lit.kind, limit)
		b := readQuoted(s, lit.open, lit.q, false, true, lit.q == '"', lit.kind, limit)
		if b.end > a.end {
			return b
		}
		return a
	}
	return readQuoted(s, lit.open, lit.q, true, false, false, lit.kind, limit)
}

// skipJoin is past what may sit between two parts of one value (see secretscan.ts skipJoin).
func skipJoin(s string, k int, joins bool, ctx *layerContext, op bool) (int, int, bool) {
	lines := 0
	if joins {
		lines = 2
	}
	g := ctx.gap(k, lines)
	broke, ops := g.broke, 0
	if op && g.k < len(s) && (s[g.k] == '+' || s[g.k] == '.') {
		after := g.k + 1
		if strings.HasPrefix(s[g.k:], "..") {
			after = g.k + 2
		}
		ops = 1
		if !joins {
			lines = 1
		}
		g = ctx.gap(after, lines)
		// Right after an operator a # can't start a value: it starts a comment (see secretscan.ts).
		if g.k < len(s) && s[g.k] == '#' {
			g = ctx.gap(after, 2)
		}
		broke = broke || g.broke
	}
	return g.k, ops, broke
}

// readAdjacent reads adjacent or concatenated string literals as one value (see secretscan.ts readAdjacent).
func readAdjacent(s string, v int, ctx *layerContext, joins bool) (reading, bool) {
	lit, ok := literalAt(s, v)
	end, count := v, 0
	// Parentheses entered after an operator and not yet closed: inside them a line break goes on with the value.
	depth := 0
	var content joined
	for ok && !ctx.seen[lit.open] {
		ctx.seen[lit.open] = true
		r := readLiteral(s, lit, ctx, len(s))
		content.add(s[r.start:min(r.end, r.start+maxContent+1)])
		count++
		end = min(len(s), r.after)
		if r.end >= len(s) {
			break
		}
		// Past the parentheses an operand closes: the chain goes on only if an operator follows (see secretscan.ts).
		gapLines := func() int {
			if joins || depth > 0 {
				return 2
			}
			return 0
		}
		after := end
		for g := ctx.gap(after, gapLines()).k; g < len(s) && s[g] == ')'; g = ctx.gap(after, gapLines()).k {
			after = g + 1
			if depth > 0 {
				depth--
			}
		}
		k, ops, broke := skipJoin(s, after, joins || depth > 0, ctx, true)
		if after != end && ops == 0 && depth == 0 {
			break
		}
		// A letter right after a closing quote is a word, not a literal's prefix.
		if k == end && k < len(s) && (isWordByte(s[k]) || strings.IndexByte("#$@", s[k]) >= 0) {
			break
		}
		if broke && !(joins || depth > 0) && ops == 0 {
			break
		}
		// An operand in parentheses: into them; and past PowerShell casts on one ('' + [string]'x').
		for ops > 0 && k < len(s) {
			if s[k] == '(' {
				k, _, _ = skipJoin(s, k+1, true, ctx, false)
				depth++
			} else if c := castEnd(s, k); s[k] == '[' && c != -1 {
				k = ctx.gap(c, gapLines()).k
			} else {
				break
			}
		}
		lit, ok = literalAt(s, k)
	}
	if count > 1 {
		return reading{span: span{v, end}, q: literal, content: content.value(""), hasContent: true, after: end}, true
	}
	return reading{}, false
}

// closerIndex is each index's next here-string closer (a line break, the quote, @), built once per layer and quote.
func closerIndex(s string, q byte) []int {
	next := make([]int, len(s)+1)
	next[len(s)] = -1
	for i := len(s) - 1; i >= 0; i-- {
		if s[i] == '\n' && i+2 < len(s) && s[i+1] == q && s[i+2] == '@' {
			next[i] = i
		} else {
			next[i] = next[i+1]
		}
	}
	return next
}

// readings are the value's readings from v, one per quoting style its start could open (see secretscan.ts readings).
func readings(s string, v int, ctx *layerContext, shellAssignment, joins bool) []reading {
	if v >= len(s) {
		return nil
	}
	at := func(k int) byte {
		if k < len(s) {
			return s[k]
		}
		return 0
	}
	c := s[v]
	n := len(s)
	var out []reading
	// A word that starts unquoted (pre"x") is a shell word only in a shell assignment.
	if shellAssignment || c == '\'' || c == '"' || (c == '$' && at(v+1) == '\'') {
		if w, ok := readShellWord(s, v, ctx); ok {
			out = append(out, w)
		}
	}
	if a, ok := readAdjacent(s, v, ctx, joins); ok {
		out = append(out, a)
	}
	if c == '"' || c == '\'' {
		if at(v+1) == c && at(v+2) == c {
			out = append(out, readTriple(s, v, c, n))
		}
		if c == '"' {
			out = append(out, readQuoted(s, v, '"', false, true, true, expanding, n), readQuoted(s, v, '"', true, false, false, expanding, n))
		} else {
			out = append(out, readQuoted(s, v, '\'', false, true, false, literal, n), readQuoted(s, v, '\'', true, true, false, literal, n))
		}
	}
	// Every other literal read its own way; a raw one also with no escapes at all; an f-string also flat.
	if lit, ok := literalAt(s, v); ok && lit.mode != modePlain {
		out = append(out, readLiteral(s, lit, ctx, n))
		if lit.raw && lit.mode == modeBS {
			out = append(out, readQuoted(s, lit.open, lit.q, false, false, false, literal, n))
		}
		if lit.interp == 'b' && lit.mode == modeBS {
			out = append(out, readQuoted(s, lit.open, lit.q, true, false, false, lit.kind, n))
		}
	}
	return out
}

// maxAnnotation is the longest annotation read between `name:` and its `=`.
const maxAnnotation = 200

// nameEnd: a secret word a quoted name ends with, once its escapes are decoded.
var nameEnd = regexp.MustCompile(`(?i)(?:api[_-]?key|secret|passw(?:or)?d|token)$`)

// sourceEscape: a source-language escape that can spell a name (hex, Unicode short, braced or long, octal).
var sourceEscape = regexp.MustCompile(`\\[xuUN0-7]`)

// digitNames: DIGIT ZERO … DIGIT NINE, in Python's \N{…} names.
var digitNames = []string{"ZERO", "ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT", "NINE"}

var latinLetter = regexp.MustCompile(`^LATIN (SMALL|CAPITAL) LETTER ([A-Z])$`)

// namedCharacter is the character a Python \N{…} name stands for, among those a secret name can be spelled with (see
// secretscan.ts namedCharacter); others are U+FFFD.
func namedCharacter(name string) string {
	n := strings.Join(strings.Fields(strings.ToUpper(name)), " ")
	if m := latinLetter.FindStringSubmatch(n); m != nil {
		if m[1] == "SMALL" {
			return strings.ToLower(m[2])
		}
		return m[2]
	}
	if d, ok := strings.CutPrefix(n, "DIGIT "); ok {
		for k, w := range digitNames {
			if d == w {
				return strconv.Itoa(k)
			}
		}
	}
	switch n {
	case "LOW LINE":
		return "_"
	case "HYPHEN-MINUS":
		return "-"
	}
	return "\uFFFD"
}

// cDeclaration: a C or C++ declaration ending where a name starts (see secretscan.ts C_DECLARATION).
var cDeclaration = regexp.MustCompile(`(?:^|\W)(?:(?:const|static|extern|unsigned|signed|volatile|constexpr|inline|register)\s+)*(?:char|wchar_t|char8_t|char16_t|char32_t|TCHAR|WCHAR|CHAR|gchar|LPSTR|LPCSTR|LPWSTR|LPCWSTR|LPTSTR|LPCTSTR|NSString|auto|(?:std::)?(?:w|u8|u16|u32)?string(?:_view)?)(?:\s+const)?[\s*&]*(?:const[\s*]*)?$`)

// literalOpenAt: a quote, or the # of a Rust raw string, at i (what can follow a literal's prefix).
func literalOpenAt(s string, i int) bool {
	return i < len(s) && (s[i] == '"' || s[i] == '\'' || s[i] == '#')
}

// nextIndexOf is, for each index, the next index at or after it that matches (-1 if none), built in one pass.
func nextIndexOf(s string, match func(int) bool) []int {
	next := make([]int, len(s)+1)
	next[len(s)] = -1
	for i := len(s) - 1; i >= 0; i-- {
		if match(i) {
			next[i] = i
		} else {
			next[i] = next[i+1]
		}
	}
	return next
}

// decodeSourceEscapes decodes a quoted name's escapes (see secretscan.ts decodeSourceEscapes); wideHex reads \x with one
// to four hex digits (C#) instead of two.
func decodeSourceEscapes(t string, wideHex bool) string {
	var b strings.Builder
	isHex := func(c byte) bool { return strings.IndexByte("0123456789abcdefABCDEF", c) >= 0 }
	hexRun := func(i, n int) bool {
		if i+n > len(t) {
			return false
		}
		for k := i; k < i+n; k++ {
			if !isHex(t[k]) {
				return false
			}
		}
		return true
	}
	put := func(code uint64) {
		if code <= 0x10FFFF {
			b.WriteRune(rune(code))
		}
	}
	for i := 0; i < len(t); {
		if t[i] != '\\' || i+1 >= len(t) {
			b.WriteByte(t[i])
			i++
			continue
		}
		e := t[i+1]
		// A backslash before a line break continues the string: nothing.
		if strings.HasPrefix(t[i+1:], "\r\n") {
			i += 3
			continue
		}
		if e == '\n' || e == '\r' || strings.HasPrefix(t[i+1:], "\u2028") || strings.HasPrefix(t[i+1:], "\u2029") {
			i += 1 + lineBreakAt(t, i+1)
			continue
		}
		if e == 'N' && i+2 < len(t) && t[i+2] == '{' {
			if k := strings.IndexByte(t[i+3:min(len(t), i+3+101)], '}'); k >= 1 && k <= 100 {
				b.WriteString(namedCharacter(t[i+3 : i+3+k]))
				i += 4 + k
				continue
			}
		}
		switch {
		case e == 'x' && wideHex && hexRun(i+2, 1):
			k := i + 2
			for k < len(t) && k-i-2 < 4 && isHex(t[k]) {
				k++
			}
			v, _ := strconv.ParseUint(t[i+2:k], 16, 32)
			put(v)
			i = k
		case e == 'x' && !wideHex && hexRun(i+2, 2):
			v, _ := strconv.ParseUint(t[i+2:i+4], 16, 32)
			put(v)
			i += 4
		case e == 'u' && i+2 < len(t) && t[i+2] == '{' && hexRun(i+3, 1):
			k := i + 3
			for k < len(t) && k-i-3 < 6 && isHex(t[k]) {
				k++
			}
			if k < len(t) && t[k] == '}' {
				v, _ := strconv.ParseUint(t[i+3:k], 16, 32)
				put(v)
				i = k + 1
			} else {
				b.WriteByte(e)
				i += 2
			}
		case e == 'u' && hexRun(i+2, 4):
			v, _ := strconv.ParseUint(t[i+2:i+6], 16, 32)
			put(v)
			i += 6
		case e == 'U' && hexRun(i+2, 8):
			v, _ := strconv.ParseUint(t[i+2:i+10], 16, 64)
			put(v)
			i += 10
		case e >= '0' && e <= '7':
			k := i + 1
			for k < len(t) && k-i-1 < 3 && t[k] >= '0' && t[k] <= '7' {
				k++
			}
			v, _ := strconv.ParseUint(t[i+1:k], 8, 32)
			put(v)
			i = k
		default:
			_, w := utf8.DecodeRuneInString(t[i+1:])
			b.WriteString(t[i+1 : i+1+w])
			i += 1 + w
		}
	}
	return b.String()
}

// layerSpans are the value spans of secret settings in one layer's text (layer coordinates, clamped to the text).
func layerSpans(s string) []span {
	var out []span
	ctx := &layerContext{s: s, memo: map[byte][]int{}, seen: map[int]bool{}, interpEnd: map[interpKey]int{}, wordEnd: map[int]int{}}
	// Each value position is read once per way of reading it (many sites converging on one value cost one reading).
	type takeKey struct {
		v                      int
		shellAssignment, joins bool
	}
	taken := map[takeKey]bool{}
	take := func(v int, shellAssignment, joins bool) {
		if taken[takeKey{v, shellAssignment, joins}] {
			return
		}
		taken[takeKey{v, shellAssignment, joins}] = true
		for _, r := range readings(s, v, ctx, shellAssignment, joins) {
			end := min(r.end, len(s))
			if end <= r.start {
				continue
			}
			text := s[r.start:end]
			if r.hasContent {
				text = r.content
			}
			if quotedValue(text, r.q) {
				out = append(out, span{r.start, end})
			}
		}
	}
	// A value, and in parentheses the value inside too (any depth).
	// Positions the walk through wrappers has gone on from (many sites reaching one chain walk it once).
	walked := map[int]bool{}
	enter := func(v int, shellAssignment, joins bool) {
		take(v, shellAssignment, joins)
		// The value in parentheses, or after PowerShell casts ([string]'x'), too (see secretscan.ts).
		// As deep as they go: every step moves forward, each position is read once (take) and walked on from once.
		for v < len(s) && (s[v] == '(' || s[v] == '[' || s[v] == '<') && !walked[v] {
			walked[v] = true
			if s[v] == '(' {
				v, _, _ = skipJoin(s, v+1, true, ctx, false)
			} else if end := castOrComment(s, v); end != -1 && ctx.gap(end, 0).k != v {
				// Past a cast or a PowerShell block comment and the gap after it (the layer's memoised walker).
				v = ctx.gap(end, 0).k
			} else {
				break
			}
			take(v, false, true)
		}
	}
	var nextEq []int
	// annotation: after `password:` at v, an annotation and then an assignment: past its =, or -1 (see secretscan.ts).
	annotation := func(v int) int {
		// Most sites have no = within reach: an index answers at once.
		if nextEq == nil {
			nextEq = nextIndexOf(s, func(i int) bool { return s[i] == '=' })
		}
		if eq := nextEq[min(v, len(s))]; eq == -1 || eq-v > maxAnnotation {
			return -1
		}
		stop := min(len(s), v+maxAnnotation)
		depth := 0
		for t := v; t < stop; {
			c := s[t]
			quoted := c == '"' || c == '\'' || c == '`'
			prefixed := !quoted && isWordByte(c) && (t == 0 || !isWordByte(s[t-1])) && (literalOpenAt(s, t+1) || (t+1 < len(s) && isWordByte(s[t+1]) && literalOpenAt(s, t+2)))
			if quoted || prefixed {
				if lit, ok := literalAt(s, t); ok {
					r := readLiteral(s, lit, ctx, stop)
					if r.end >= stop {
						return -1
					}
					t = r.after
					continue
				}
			}
			switch {
			case strings.IndexByte("[({<", c) >= 0:
				depth++
			case c == '>' && depth > 0 && (t == 0 || s[t-1] != '='):
				depth--
			case strings.IndexByte(")]}", c) >= 0:
				depth--
				if depth < 0 {
					return -1
				}
			case depth == 0:
				if lineBreakAt(s, t) > 0 || c == ';' || c == ',' || c == '#' || (c == '/' && t+1 < len(s) && s[t+1] == '/') {
					return -1
				}
				if c == '=' {
					if t == v || (t+1 < len(s) && (s[t+1] == '=' || s[t+1] == '>')) || strings.IndexByte("!<>=:", s[t-1]) >= 0 {
						return -1
					}
					return t + 1
				}
			}
			t++
		}
		return -1
	}
	// cDeclared: whether the name starting at nameStart is declared C-style (char *password = …).
	cDeclared := func(nameStart int) bool {
		a := nameStart
		for a > 0 && nameStart-a < 120 && lineBreakAt(s, a-1) == 0 {
			a--
		}
		return cDeclaration.MatchString(s[a:nameStart])
	}
	// site: a setting whose name runs from nameStart to i: its operator, annotation and value.
	site := func(nameStart, i int) {
		for k := 0; k < 4 && i < len(s) && strings.IndexByte(`}]'"\`, s[i]) >= 0; k++ {
			i++
		}
		beforeGap := i
		i = ctx.gap(i, 0).k // const password /* c */ = …
		// C++ direct initialisation of a declared name (std::string password("x"), password{"x"}).
		if i < len(s) && (s[i] == '(' || s[i] == '{') && cDeclared(nameStart) {
			k, _, _ := skipJoin(s, i+1, true, ctx, false)
			enter(k, false, true)
			return
		}
		op := operatorEnd(s, i)
		if op == -1 {
			// var password string = "…": a type, then the operator.
			t := skipType(s, i)
			if t == i {
				return
			}
			op = operatorEnd(s, ctx.gap(t, 0).k)
			if op == -1 || s[op-1] == ':' {
				return
			}
		}
		// A shell assignment (NAME=value: nothing around the =) reads its whole word; elsewhere comments may come
		// between the operator and the value.
		shellAssignment := s[op-1] == '=' && op-i == 1 && i == beforeGap && skipScanGap(s, op) == op
		v := op
		if !shellAssignment {
			v = ctx.gap(op, 1).k
		}
		// password: |⏎  value: a YAML block scalar, the indented lines under it (see secretscan.ts yamlBlock).
		if s[op-1] == ':' && v < len(s) && (s[v] == '|' || s[v] == '>') {
			if b, ok := yamlBlock(s, v, ctx.indentAt(nameStart), ctx); ok {
				out = append(out, b)
				return
			}
		}
		// password: <annotation> = "…": the annotation isn't a value; what's assigned is.
		if s[op-1] == ':' && op-i == 1 {
			if a := annotation(v); a != -1 {
				enter(ctx.gap(a, 1).k, false, false)
				return
			}
		}
		_, isLit := literalAt(s, v)
		enter(v, shellAssignment, isLit && cDeclared(nameStart))
		// A shell-style = may still be a source assignment with a comment right after it (see secretscan.ts).
		if shellAssignment && op < len(s) && (s[op] == '/' || s[op] == '<') {
			if past := ctx.gap(op, 1).k; past != op {
				_, lit := literalAt(s, past)
				enter(past, false, lit && cDeclared(nameStart))
			}
		}
		// A # there may also start a comment: the value past it is read too (see secretscan.ts).
		if v < len(s) && s[v] == '#' {
			if past := ctx.gap(op, 2).k; past != v {
				enter(past, false, false)
			}
		}
	}
	for _, m := range nameWord.FindAllStringIndex(s, -1) {
		i := m[1]
		if i < len(s) && isWordByte(s[i]) {
			continue // password_hint, tokens
		}
		a := m[0]
		for a > 0 && m[0]-a < 120 && isWordByte(s[a-1]) {
			a--
		}
		site(a, i)
	}
	// Quoted names spelled with escapes: a forward pass over the quoted strings (backslash escapes, one line), once for
	// each quote; each that holds an escape is decoded both ways it could be (see secretscan.ts).
	quotes := ""
	if strings.IndexByte(s, '\\') >= 0 {
		quotes = `"'`
	}
	for qi := 0; qi < len(quotes); qi++ {
		c := quotes[qi]
		for i := 0; i < len(s); {
			if s[i] == '\\' {
				i += 2
				continue
			}
			if s[i] != c {
				i++
				continue
			}
			j := i + 1
			escaped := false
			for j < len(s) && s[j] != c && lineBreakAt(s, j) == 0 {
				if s[j] == '\\' {
					escaped = true
					j += 2
					if j < len(s) && s[j-1] == '\r' && s[j] == '\n' {
						j++ // a continuation over CRLF too
					}
				} else {
					j++
				}
			}
			if j >= len(s) || s[j] != c {
				i++
				continue
			}
			if escaped {
				name := s[i+1 : j]
				if nameEnd.MatchString(decodeSourceEscapes(name, false)) || nameEnd.MatchString(decodeSourceEscapes(name, true)) {
					site(j, j)
				}
			}
			i = j + 1
		}
	}
	return out
}

// mayHoldName: whether decoding could still make a secret name in a text (see secretscan.ts mayHoldName).
func mayHoldName(t string) bool {
	if nameWord.MatchString(t) {
		return true
	}
	return strings.IndexByte(t, '\\') >= 0 && (sourceEscape.MatchString(t) || nameWord.MatchString(continuations.ReplaceAllString(t, "")))
}

// continuations: backslash runs with the line break (raw or JSON-escaped) a continuation may follow them with.
var continuations = regexp.MustCompile(`\\+(?:\r\n|[\n\r\x{2028}\x{2029}nr])?`)

// secretAssignmentSpans are the spans of the original text holding a quoted secret setting's value, in any quoting
// style and at any depth of JSON encoding (overlapping, unsorted).
func secretAssignmentSpans(text string) []span {
	var out []span
	// Decoding can spell a secret word only through an escape (mayHoldName): a text (or layer) with neither a secret
	// word nor such an escape holds none, deeper too.
	if !mayHoldName(text) {
		return nil
	}
	cur := &layer{text: text}
	for depth := 0; cur != nil && depth <= maxLayers; depth++ {
		// Also read with typographic quotes as ASCII ones (PowerShell takes “…” ‘…’ as string quotes; see secretscan.ts):
		// a view of its own, mapped back to the original through the layer's spans.
		views := []layer{*cur}
		if smartQuote.MatchString(cur.text) {
			views = append(views, asciiQuoteLayer(*cur))
		}
		for _, v := range views {
			for _, r := range layerSpans(v.text) {
				sp := r
				if v.from != nil {
					sp = span{v.from[r.start], v.to[r.end-1]}
				}
				out = append(out, span{max(0, sp.start), min(len(text), sp.end)})
			}
		}
		if !mayHoldName(cur.text) {
			break
		}
		cur = decodeLayer(*cur)
	}
	return out
}

// castOrComment is where the gap after a PowerShell cast, or a PowerShell block comment, at v starts (the comment
// itself is the gap walker's); -1 if neither is there.
func castOrComment(s string, v int) int {
	if strings.HasPrefix(s[v:], "<#") {
		return v
	}
	return castEnd(s, v)
}

// castEnd is past a PowerShell type literal at v ([string], [System.String], [List[string]]), or -1 (see secretscan.ts).
func castEnd(s string, v int) int {
	if v+1 >= len(s) || s[v] != '[' || !((s[v+1]|0x20 >= 'a' && s[v+1]|0x20 <= 'z') || s[v+1] == '_') {
		return -1
	}
	depth := 0
	for t := v; t < len(s) && t < v+200; t++ {
		c := s[t]
		switch {
		case c == '[':
			depth++
		case c == ']':
			depth--
			if depth == 0 {
				return t + 1
			}
		case isWordByte(c) || c == '.' || c == ',' || c == '`' || c == ' ':
		default:
			return -1
		}
	}
	return -1
}

// indentAt is the indentation (spaces and tabs) of the line holding position p, every line measured once per layer.
func (ctx *layerContext) indentAt(p int) int {
	s := ctx.s
	if ctx.indents == nil {
		ctx.indents = make([]int32, len(s)+1)
		for a := 0; a <= len(s); {
			n := 0
			for a+n < len(s) && (s[a+n] == ' ' || s[a+n] == '\t') {
				n++
			}
			e := a
			for e < len(s) && s[e] != '\n' && s[e] != '\r' {
				e++
			}
			for k := a; k <= e && k <= len(s); k++ {
				ctx.indents[k] = int32(n)
			}
			a = e + 1
		}
	}
	return int(ctx.indents[min(p, len(s))])
}

// yamlIndicator is a YAML block scalar header's start: | or >, and its indentation and chomping indicators.
var yamlIndicator = regexp.MustCompile(`^[|>](?:[1-9][+-]?|[+-][1-9]?)?`)

// yamlBlock is a YAML block scalar's value at v: every line after the header indented more than the key's line, from
// its first character to the end of its last non-blank line (see secretscan.ts). The header's line end comes from the
// layer's index; the lines from a per-layer budget, past which the rest of the text is the value.
func yamlBlock(s string, v, keyIndent int, ctx *layerContext) (span, bool) {
	ind := yamlIndicator.FindString(s[v:min(len(s), v+3)])
	k := v + len(ind)
	for k < len(s) && (s[k] == ' ' || s[k] == '\t') {
		k++
	}
	if k < len(s) && s[k] != '#' && s[k] != '\n' && s[k] != '\r' {
		return span{}, false
	}
	eol := ctx.lineEnd(k, 'p')
	p := len(s)
	if eol < len(s) {
		p = eol + 1
		if s[eol] == '\r' && eol+1 < len(s) && s[eol+1] == '\n' {
			p = eol + 2
		}
	}
	start, end := -1, -1
	budget := 4*len(s) + 4096
	for p < len(s) {
		// Spent before this line is even looked at: the rest of the text (fail-closed), at no further cost.
		if ctx.yamlWork > budget {
			if start == -1 {
				start = p
			}
			return span{start, len(s)}, true
		}
		// The line's end from the layer's index (LF, CR or CRLF), in constant time however long the line.
		e := ctx.lineEnd(p, 'p')
		ctx.yamlWork += e - p + 1
		lead := 0
		for p+lead < e && (s[p+lead] == ' ' || s[p+lead] == '\t') {
			lead++
		}
		if p+lead < e {
			if lead <= keyIndent {
				break
			}
			if start == -1 {
				start = p + lead
			}
			end = e
		}
		if e < len(s) && s[e] == '\r' && e+1 < len(s) && s[e+1] == '\n' {
			p = e + 2
		} else {
			p = e + 1
		}
	}
	if start == -1 {
		return span{}, false
	}
	return span{start, end}, true
}

// smartQuote matches the typographic quotes PowerShell reads as string quotes: double “ ” „, single ‘ ’ ‚ ‛.
var smartQuote = regexp.MustCompile("[\u201C\u201D\u201E\u2018\u2019\u201A\u201B]")

// asciiQuoteLayer is a layer's text with its typographic quotes as ASCII ones (three bytes each become one), each byte
// mapped to the original text's span.
func asciiQuoteLayer(l layer) layer {
	var b strings.Builder
	from := make([]int, 0, len(l.text))
	to := make([]int, 0, len(l.text))
	add := func(c byte, start, end int) {
		b.WriteByte(c)
		if l.from != nil {
			from = append(from, l.from[start])
			to = append(to, l.to[end-1])
		} else {
			from = append(from, start)
			to = append(to, end)
		}
	}
	for i := 0; i < len(l.text); {
		r, w := utf8.DecodeRuneInString(l.text[i:])
		switch r {
		case '\u201C', '\u201D', '\u201E':
			add('"', i, i+w)
		case '\u2018', '\u2019', '\u201A', '\u201B':
			add('\'', i, i+w)
		default:
			for k := 0; k < w; k++ {
				add(l.text[i+k], i+k, i+k+1)
			}
		}
		i += w
	}
	return layer{text: b.String(), from: from, to: to}
}

// mergeSpans sorts and merges spans.
func mergeSpans(spans []span) []span {
	sorted := append([]span(nil), spans...)
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].start != sorted[j].start {
			return sorted[i].start < sorted[j].start
		}
		return sorted[i].end > sorted[j].end
	})
	var out []span
	for _, s := range sorted {
		if n := len(out); n > 0 && s.start <= out[n-1].end {
			out[n-1].end = max(out[n-1].end, s.end)
		} else {
			out = append(out, s)
		}
	}
	return out
}
