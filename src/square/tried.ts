// What a finished task did after its last change, as a fact and not as a judgement: tests passed, tests failed, something was run, or nothing was.
// Rules only. It reads the list of steps T3 Code keeps for each task, and keeps no words of it.
export interface Step { type?: string; status?: string; text?: string; commandInput?: string; commandOutput?: string; textTruncated?: boolean }
/** page: only pages and styles were changed. Those are looked at, not run. */
export interface Tried { files: number; how: 'passed' | 'failed' | 'tests' | 'ran' | 'none'; page?: true }

const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|vue|svelte|sql|sh|ps1|lua|exs?|scala|dart|html|s?css)$/i;
const PAGE = /\.(?:html|s?css)$/i;
const TEST = /\b(?:pytest|vitest|jest|mocha|playwright test|cypress run|go test|cargo (?:test|nextest)|node --test|rspec|phpunit|dotnet test|ctest|tox|unittest|swift test|(?:npm|pnpm|yarn|bun|deno|make|just|rake|mix|sbt|bazel|mvn|gradlew?)(?: \S+){0,3} ?[\w:.-]*test[\w:.-]*)\b/i;
const BAD = /\b[1-9]\d* (?:tests? )?(?:failed|failing|failures?)\b|\bFAILED\b|(?:^|\n)\s*not ok \d|\bfail(?:ures|ed)?[:=]? [1-9]|Tests:\s+\d+ failed|command not found|is not recognized as/;
const GOOD = /\b[1-9]\d* (?:tests? )?pass(?:ed|ing)?\b|\bpass(?:ed)? [1-9]|\bok\b|\bOK\b|\bPASS\b|test result: ok|all tests pass/i;
/** Commands that look, move or tidy up, and try nothing out. */
const LOOKS = /^(?:ls|dir|cat|head|tail|grep|rg|find|git|gh|cd|pwd|echo|printf|mkdir|rm|cp|mv|wc|which|sed|awk|tree|stat|touch|chmod|sleep|kill|pkill|ps|date|type|true|test|\[|Get-\w+|Set-\w+|New-Item|Remove-Item|Select-\w+|Write-\w+|Start-Sleep)(?:\s|$)/;
const tries = (cmd: string) => cmd.replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\s*\1\b/g, ' ').split(/&&|\|\||;|\n|\|/).map((x) => x.trim().replace(/^(?:\w+=\S+\s+)+|^(?:sudo|time|env|timeout \S+)\s+/g, '')).some((x) => x && !LOOKS.test(x) && !/^[#)(}{]/.test(x));
const writes = (cmd: string) => /(?:^|[^2&>=])>{1,2}\s*["']?[\w./~\\-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|php|c|cc|cpp|h|sh|vue|swift|kt|cs)\b|\bsed -i\b|\bapply_patch\b/.test(cmd);
/** The file a change was made to: the first line of what T3 Code shows for it, up to the comparison. */
const fileOf = (text: string) => text.split(/\n| diff --git | --- /)[0]!.trim();

/** Steps in order, oldest first. Null when no code was changed: then there is nothing to try. */
export function tried(steps: Step[]): Tried | null {
  const files = new Set<string>();
  let last = -1;
  steps.forEach((s, i) => {
    if (s.status === 'failed' && s.type === 'file_change') return;
    if (s.type === 'file_change' && CODE.test(fileOf(s.text ?? ''))) files.add(fileOf(s.text ?? '')), (last = i);
    else if (s.type === 'command_execution' && writes(s.commandInput ?? '')) files.add(`by command ${i}`), (last = i);
  });
  if (last < 0) return null;
  // One command can write a file and then run it.
  const after = steps.slice(last).filter((s, i) => s.type === 'command_execution' && tries(s.commandInput ?? '') && (i > 0 || writes(s.commandInput ?? ''))), test = after.filter((s) => TEST.test(s.commandInput ?? '')).at(-1), out = test?.commandOutput ?? '';
  // Other tools, a browser for example, can try things as well.
  const other = steps.slice(last + 1).some((s) => s.type === 'dynamic_tool' && /browser|chrome|playwright|preview|screenshot|device_/i.test((s.text ?? '').slice(0, 160)));
  return { files: files.size, ...([...files].every((f) => PAGE.test(f)) ? { page: true as const } : {}), how: test ? (test.status === 'failed' || BAD.test(out) ? 'failed' : GOOD.test(out) ? 'passed' : 'tests') : after.length || other ? 'ran' : 'none' };
}
