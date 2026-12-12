package main

import (
	"strings"
	"testing"
)

func TestEscapedSpellingsAreRead(t *testing.T) {
	const id = "rec_00000000000000000000000001"
	for _, line := range []string{
		`{"x":"\u0072ec_00000000000000000000000001"}`,
		`{"m":"{\"t\":\"\\u0072ec_00000000000000000000000001\"}"}`,
	} {
		ids := recordIDsIn([]byte(line))
		if len(ids) != 1 || string(ids[0]) != id {
			t.Fatalf("%s: ids %q", line, ids)
		}
	}
	if !callsUncitedTool([]byte(`{"name":"tensorbank_\u0077atches"}`)) {
		t.Fatal("escaped tool name not seen")
	}
	if callsUncitedTool([]byte(`{"name":"tensorbank_search"}`)) {
		t.Fatal("a cited tool counted")
	}
	var b bodyBuffer
	b.noteRawRefs([]byte(`{"type":"tool_result","content":"\u0072ec_00000000000000000000000001 via tensorbank_\u0070eople"}`))
	if !b.private || len(b.refs) != 1 || b.refs[0] != id {
		t.Fatalf("private=%v refs=%v", b.private, b.refs)
	}
}

// QC248: record ids and uncited tool names written as Markdown shows them are read.
func TestMarkdownSpellings(t *testing.T) {
	id := "rec_0123456789abcdefghjkmnpqrs"
	for _, s := range []string{`see rec\_` + id[4:], "see rec&#95;" + id[4:], "see rec&lowbar;" + id[4:]} {
		found := false
		for _, got := range recordIDsIn([]byte(s)) {
			found = found || string(got) == id
		}
		if !found {
			t.Errorf("%q: id not read", s)
		}
	}
	for _, s := range []string{`tensorbank\_people`, "tensorbank&#95;people", "tensorbank&#x5F;watches"} {
		if !callsUncitedTool([]byte(s)) {
			t.Errorf("%q: tool not read", s)
		}
	}
}

// QC249: every named character reference (html.UnescapeString): &fjlig; is fj.
func TestAllNamedReferences(t *testing.T) {
	id := "rec_" + strings.Repeat("0", 24) + "fj"
	found := false
	for _, got := range recordIDsIn([]byte("see rec_" + strings.Repeat("0", 24) + "&fjlig;")) {
		found = found || string(got) == id
	}
	if !found {
		t.Fatal("&fjlig; not decoded")
	}
}

// QC315: a NUL inside an id or tool name, written or decoded from an escape, is read without it (as the server stores it).
func TestNulSplitSpellings(t *testing.T) {
	id := "rec_0123456789abcdefghjkmnpqrs"
	for _, s := range []string{`{"x":"rec_\u0000` + id[4:] + `"}`, "see rec_\x00" + id[4:], `{"m":"{\"t\":\"rec_\\u0000` + id[4:] + `\"}"}`} {
		found := false
		for _, got := range recordIDsIn([]byte(s)) {
			found = found || string(got) == id
		}
		if !found {
			t.Errorf("%q: id not read", s)
		}
	}
	if !callsUncitedTool([]byte(`{"name":"tensorbank_\u0000people"}`)) {
		t.Fatal("NUL-split tool name not seen")
	}
	// QC316: a NUL splitting an entity or escape (decoded from \u0000) is read through too.
	if !callsUncitedTool([]byte(`{"name":"tensorbank&\u0000#95;people"}`)) {
		t.Fatal("NUL-split entity not seen")
	}
	found := false
	for _, got := range recordIDsIn([]byte(`{"x":"rec&\u0000#95;` + id[4:] + `"}`)) {
		found = found || string(got) == id
	}
	if !found {
		t.Fatal("NUL-split entity in an id not read")
	}
}
