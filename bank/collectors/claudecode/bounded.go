package main

import (
	"bufio"
	"io"
	"regexp"
	"strings"
)

// Memory bounds for parsing a session file of any size: one JSONL line is read up to lineMax (a
// longer one, such as a huge tool output, is skipped as it streams past), and the rendered body
// keeps only what finishBody can use when it cuts a long session to bodyMax.
const (
	lineMax      = 24 << 20
	bodySlack    = 64 << 10
	bodyHeadKeep = bodyMax*2/3 + bodySlack
	bodyTailKeep = bodyMax/3 + bodySlack
)

// skippedEntry is written into a body where a line too large to read was skipped.
const skippedEntry = "\n*[an entry too large to read was skipped]*\n\n"

// readLine returns the next line (with its newline, if any). A line longer than lineMax is read
// past without being kept: too is true and line is nil. err is io.EOF after the last line.
func readLine(br *bufio.Reader) (line []byte, too bool, err error) {
	for {
		part, e := br.ReadSlice('\n')
		if !too {
			if len(line)+len(part) > lineMax {
				too, line = true, nil
			} else {
				line = append(line, part...)
			}
		}
		if e == bufio.ErrBufferFull {
			continue
		}
		if too {
			line = nil
		}
		return line, too, e
	}
}

// bodyBuffer collects a rendered body, keeping its first bodyHeadKeep bytes and its last
// bodyTailKeep: finishBody keeps the first two thirds and the last third of bodyMax, so a body
// longer than both is cut the same way it would have been, without being held whole. The slack on
// each side covers the session header added in front and a character cut at the seam.
type bodyBuffer struct {
	head    []byte
	tail    []byte
	dropped bool
	// Every TensorBank record id the whole body names (in order, once each), and the end of the last write
	// (an id split across two writes is still found): kept apart from the body, so cutting a long
	// session's middle can't drop the dependencies of what the rest repeats.
	refs     []string
	seen     map[string]bool
	carry    []byte
	overflow bool // more references than the list may hold (refsBudget)
	capped   bool // references may be missing (more than maxTrackedRefs, or an entry skipped as too long): overflow
	// private: the raw session called a TensorBank tool whose answer isn't made of cited records (uncitedToolRe), seen
	// before anything is rendered or cut, so the session is sent owner-only however its body is shortened.
	private bool
}

// noteRefs records the record ids in p (and across the seam with the previous write).
func (b *bodyBuffer) noteRefs(p []byte) {
	buf := append(append([]byte(nil), b.carry...), p...)
	for _, id := range recordIDsIn(buf) {
		if b.seen == nil {
			b.seen = map[string]bool{}
		}
		if !b.seen[string(id)] {
			if len(b.refs) >= maxTrackedRefs {
				b.capped = true // memory stays bounded; the session is sent lineage-incomplete
				break
			}
			b.seen[string(id)] = true
			b.refs = append(b.refs, string(id))
		}
	}
	if k := len(buf) - 40; k > 0 {
		buf = buf[k:]
	}
	b.carry = buf
}

// uncitedToolRe names the TensorBank tools whose answers carry details no record citation bounds (watched questions,
// people, projects, connection status, a bot's index, work, commitments, voice profiles, handoffs): the server's UNCITED_TOOLS
// (textrefs.ts).
var uncitedToolRe = regexp.MustCompile(`tensorbank_(watches|people|list_projects|connection_status|index|next_work|commitments|voice(?:_drafts|_posted)?|handoffs?|ask_librarian|librarian_briefs)\b`)

// noteRawRefs records the record ids a raw transcript line names, before anything in it is redacted or rendered
// (redaction can drop a value, and with it an id; ids are never secrets). Bounded as noteRefs is.
func (b *bodyBuffer) noteRawRefs(line []byte) {
	if !b.private && callsUncitedTool(line) {
		b.private = true
	}
	for _, id := range recordIDsIn(line) {
		if b.seen == nil {
			b.seen = map[string]bool{}
		}
		if b.seen[string(id)] {
			continue
		}
		if len(b.refs) >= maxTrackedRefs {
			b.capped = true
			return
		}
		b.seen[string(id)] = true
		b.refs = append(b.refs, string(id))
	}
}

func (b *bodyBuffer) Write(p []byte) (int, error) {
	b.noteRefs(p)
	n := len(p)
	if room := bodyHeadKeep - len(b.head); room > 0 {
		k := min(room, len(p))
		b.head = append(b.head, p[:k]...)
		p = p[k:]
	}
	if len(p) == 0 {
		return n, nil
	}
	b.tail = append(b.tail, p...)
	if len(b.tail) > 2*bodyTailKeep {
		b.tail = append([]byte(nil), b.tail[len(b.tail)-bodyTailKeep:]...)
		b.dropped = true
	}
	return n, nil
}

func (b *bodyBuffer) WriteString(s string) (int, error) { return b.Write([]byte(s)) }

// finish is finishBody for header followed by the collected body. While nothing was dropped it is
// exactly that. Once the middle was dropped, the two retained parts are finished apart, as
// finishBody would: the header and head are redacted, cut to two thirds of bodyMax and redacted
// again on their own; the tail's last third is kept as it was rendered (every message is redacted
// when rendered). Redacting the parts joined would read across the seam, where a container cut in
// half could fail closed through the end and erase the tail.
func (b *bodyBuffer) finish(header string, n *int) string {
	body, over := withRefs(b.finishCut(header, n), b.refs)
	b.overflow = over || b.capped
	return body
}

// refsBudget is the most the list of records an omitted part named may add to a body (the body stays
// within the server's record limit). A session naming more is sent lineage-incomplete (overflow): no app
// or bot reads it until the server has read its original, never without the rest of its dependencies.
const refsBudget = 400_000

// maxTrackedRefs bounds the distinct record ids a session's buffer remembers (a few MB at most).
const maxTrackedRefs = 50_000

// withRefs appends, as citations, the record ids the whole session named that its (cut) body no longer
// shows: the server makes each a dependency of the session.
func withRefs(body string, refs []string) (string, bool) {
	// What the kept body still names, read as the server reads it (an id run into a word doesn't count).
	kept := map[string]bool{}
	for _, id := range recordIDsIn([]byte(body)) {
		kept[string(id)] = true
	}
	var missing []string
	size, over := 0, false
	for _, id := range refs {
		if kept[id] {
			continue
		}
		if size+len(id)+3 > refsBudget {
			over = true
			break
		}
		missing = append(missing, "["+id+"]")
		size += len(id) + 3
	}
	if len(missing) == 0 {
		return body, over
	}
	return body + "\n\n> TensorBank records named in the omitted part: " + strings.Join(missing, " ") + "\n", over
}

func (b *bodyBuffer) finishCut(header string, n *int) string {
	if !b.dropped {
		return finishBody(header+string(b.head)+string(b.tail), n)
	}
	head := redacted(header+string(b.head), n)
	head = redacted(head[:utf8Floor(head, min(len(head), bodyMax*2/3))], n)
	tail := string(b.tail)
	tail = tail[utf8Floor(tail, len(tail)-bodyMax/3):]
	return head + "\n\n*[… middle of a very long session omitted …]*\n\n" + tail
}

var _ io.Writer = (*bodyBuffer)(nil)
