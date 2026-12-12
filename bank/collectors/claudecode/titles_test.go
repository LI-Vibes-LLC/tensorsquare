package main

import (
	"strings"
	"testing"
)

func TestExternalTitlesAreReadForReferences(t *testing.T) {
	const ref = "rec_00000000000000000000000003"
	title := `Buying Globex; source_token = "` + ref + `"`
	s, err := ParseCodex(strings.NewReader(codexSample), "x", codexNames{index: map[string]string{"01a14201-208d-7641-94f0-2755a212cf86": title}})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(s.Title, ref) {
		t.Fatalf("title kept the token: %s", s.Title)
	}
	found := false
	for _, r := range s.Refs {
		found = found || r == ref
	}
	if !found {
		t.Fatalf("codex: refs %v lack the title's record", s.Refs)
	}
	c, err := ParseTranscriptWith(strings.NewReader(`{"type":"user","sessionId":"cc1","message":{"role":"user","content":"hello"}}`+"\n"), "cc1", map[string]*t3Thread{"cc1": {Title: title + " via tensorbank_watches"}})
	if err != nil {
		t.Fatal(err)
	}
	found = false
	for _, r := range c.Refs {
		found = found || r == ref
	}
	if !found || !c.Private {
		t.Fatalf("claude: refs %v private %v", c.Refs, c.Private)
	}
}
