import { describe, expect, it } from 'vitest';
import { parseAppQuery } from '../src/memory.js';
import { splitFilters } from '../src/search/filters.js';

// Filters written into a search: the Library's search box and apps' search read them alike (QC001 B3, QC406-1, QC407-4).
describe('search filters', () => {
  it('takes finished filters, quoted values whole, and leaves phrases and unfinished ones', () => {
    expect(splitFilters('tag:tb-test ', false)).toEqual({ rest: '', found: { tag: 'tb-test' } });
    expect(splitFilters('tag:tb', false)).toEqual({ rest: 'tag:tb', found: null }); // still typing
    expect(splitFilters('tag:TB-test', true)).toEqual({ rest: '', found: { tag: 'tb-test' } });
    expect(splitFilters('launch project:"Big Project" notes', true)).toEqual({ rest: 'launch notes', found: { project: 'Big Project' } });
    expect(splitFilters('project:"Big Project"', false)).toEqual({ rest: 'project:"Big Project"', found: null });
    expect(splitFilters('project:"Big ', false).found).toBeNull();
    expect(splitFilters('project:"Big', true).found).toBeNull();
    expect(splitFilters('"search tag:urgent now" ', false)).toEqual({ rest: '"search tag:urgent now" ', found: null });
    expect(splitFilters('"search tag:urgent now" tag:x', true)).toEqual({ rest: '"search tag:urgent now" ', found: { tag: 'x' } });
    expect(splitFilters('kind:weird ', false).found).toBeNull();
    expect(splitFilters('kind:Derived ', false).found).toEqual({ kind: 'derived' });
  });

  it("apps' search keeps a filter inside a quoted phrase as part of the phrase", () => {
    expect(parseAppQuery('"search tag:urgent now"')).toEqual({ text: '"search tag:urgent now"', filters: { project: undefined, type: undefined, tag: undefined, source: undefined, kind: undefined } });
    expect(parseAppQuery('"exact words" tag:Urgent').filters.tag).toBe('urgent');
  });
});
