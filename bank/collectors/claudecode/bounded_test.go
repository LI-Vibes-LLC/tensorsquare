package main

import (
	"bufio"
	"fmt"
	"io"
	"strings"
	"testing"
)

func TestReadLineSkipsOversizedLines(t *testing.T) {
	huge := strings.Repeat("x", lineMax+10)
	br := bufio.NewReaderSize(strings.NewReader("first\n"+huge+"\nlast"), 1<<20)
	var got []string
	var skipped int
	for {
		line, too, err := readLine(br)
		if too {
			skipped++
		} else if len(line) > 0 {
			got = append(got, strings.TrimSpace(string(line)))
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	if skipped != 1 || strings.Join(got, ",") != "first,last" {
		t.Fatalf("skipped %d, lines %v", skipped, got)
	}
}

func TestBodyBufferCutsLikeTheWholeBody(t *testing.T) {
	for _, size := range []int{1000, bodyMax - 10, bodyMax + 10, 3 * bodyMax, 10 * bodyMax} {
		var whole strings.Builder
		var b bodyBuffer
		for i := 0; whole.Len() < size; i++ {
			chunk := fmt.Sprintf("\n### You · message %d\n\n%s é\n\n", i, strings.Repeat("words and more words ", 1+i%400))
			whole.WriteString(chunk)
			b.WriteString(chunk)
		}
		header := "# Title\n\n*Claude Code session `abc`*\n\n"
		n1, n2 := 0, 0
		want := finishBody(header+whole.String(), &n1)
		got := b.finish(header, &n2)
		if got != want {
			t.Fatalf("size %d: bounded body differs (len %d vs %d)", size, len(got), len(want))
		}
		if len(b.head)+len(b.tail) > bodyHeadKeep+2*bodyTailKeep {
			t.Fatalf("size %d: kept %d bytes", size, len(b.head)+len(b.tail))
		}
	}
}

func TestBodyBufferKeepsTailAfterLargeRedactedContainer(t *testing.T) {
	// A message holding a secret-named array of many values renders as a long run of markers; the
	// middle of the session (and so that array) is dropped, and the last messages must survive.
	var whole strings.Builder
	var b bodyBuffer
	parts := []string{"\n### You\n\nstart of session\n\n"}
	var arr strings.Builder
	arr.WriteString(`{"token": [`)
	for i := 0; i < 150_000; i++ {
		if i > 0 {
			arr.WriteString(", ")
		}
		arr.WriteString(`"[REDACTED:secret-field]"`)
	}
	arr.WriteString("]}")
	parts = append(parts, "\n### Tool\n\n"+arr.String()+"\n\n", "\n### Claude\n\nfinal answer kept\n\n")
	for _, p := range parts {
		whole.WriteString(p)
		b.WriteString(p)
	}
	n1, n2 := 0, 0
	want := finishBody("# T\n\n"+whole.String(), &n1)
	got := b.finish("# T\n\n", &n2)
	if !strings.Contains(got, "final answer kept") || !strings.Contains(got, "start of session") {
		t.Fatalf("lost the head or tail: %d bytes", len(got))
	}
	if got != want {
		t.Fatalf("bounded differs from whole (%d vs %d bytes)", len(got), len(want))
	}
}

func TestHugeTranscriptLineIsSkipped(t *testing.T) {
	big := `{"type":"user","sessionId":"s1","message":{"role":"user","content":"` + strings.Repeat("y", lineMax) + `"}}`
	small := `{"type":"user","sessionId":"s1","timestamp":"2026-10-20T10:00:00Z","message":{"role":"user","content":"Fix the build"}}`
	s, err := ParseTranscript(strings.NewReader(big+"\n"+small+"\n"), "fallback")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(s.Body, "Fix the build") || !strings.Contains(s.Body, "too large to read") || strings.Contains(s.Body, "yyyy") {
		t.Fatalf("body: %.300s", s.Body)
	}
}
