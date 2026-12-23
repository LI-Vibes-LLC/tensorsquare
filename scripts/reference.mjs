import { readFileSync, writeFileSync } from 'node:fs';
import { ACTS, LOOKS, ALONE, ALONE_READS, kindOf, says } from '../src/catalog.ts';
import { bankTools } from '../src/mcp.ts';
import { squareTools } from '../src/tools.ts';
import { agentTools } from '../src/agents.ts';
import { SettingsStore } from '../src/settings.ts';

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const table = (heads, rows) => [heads, heads.map(() => '---'), ...rows]
  .map(row => '| ' + row.map(v => String(v).replaceAll('|', '\\|').replaceAll('\n', '<br>')).join(' | ') + ' |').join('\n');
const code = s => '`' + s + '`';
function page(name, body) {
  const file = 'docs/technical/' + name + '.md', old = read(file);
  const parts = old.split(/<!-- (?:begin|end) reference -->/);
  if (parts.length !== 3 || !old.includes('<!-- begin reference -->') || !old.includes('<!-- end reference -->')) throw Error(file + ' needs reference marks');
  const next = parts[0] + '<!-- begin reference -->\n\n' + body + '\n\n<!-- end reference -->' + parts[2];
  if (next === old) return;
  if (process.argv.includes('--check')) throw Error(file + ' is stale. Run node scripts/reference.mjs');
  writeFileSync(file, next);
}

function entries(list) {
  return table(['Name','Area','Purpose','Fields','Extra check'], Object.entries(list).map(([name,e]) => [
    code(name), e.area, e.title + (e.reads ? ' (read)' : e.begins ? ' (starts work)' : ''), Object.entries(e.with ?? {}).map(([k,f]) =>
      code(k) + ' (' + kindOf(f) + ') ' + says(f).replace(/^\*/, '**required** ')).join('<br>') || '-',
    e.others ? 'Outside text' : typeof e.word === 'function' ? 'Depends on inputs or state' : e.word ?? '-'
  ]));
}
page('actions', ['## Reads', entries(LOOKS), '## Actions', entries(ACTS), '## Owner only',
  table(['Operation','Reason'], [...Object.entries(ALONE_READS), ...Object.entries(ALONE)])].join('\n\n'));

const examples = {
  memory_search:{query:'paper boats'}, memory_get:{id:'example'}, memory_save:{text:'The paper boat floated.'}, memory_brief:{},
  square_draft:{kind:'post',title:'Launch',text:'The boat floated.',material:[{ref:'trial',text:'The boat floated.'}],sources:[{ref:'trial',claim:'The boat floated.',quote:'The boat floated.'}]},
  square_ask_owner:{question:'Which paper should we use?'}, square_guess:{call:'example',guess:8,because:'One sheet left.'},
  square_how:{question:'How do I start a task?'}, square_look:{what:'make'}, square_do:{action:'settings/set',with:{patch:{mode:'dark'}}},
  reach_list:{}, reach_heard:{items:[{kind:'question',text:'Does it float?'}]}, reach_numbers:{numbers:[{name:'followers',value:8}]},
  reach_votes:{episode:'example',a:4,b:2}, reach_guess:{post:'example',views:8,because:'Small audience.'},
  loop_wants:{}, loop_bring:{items:[{url:'https://example.org/boat',text:'The boat floated.'}]}
};
function fields(schema, prefix = '') {
  return Object.entries(schema.properties ?? {}).flatMap(([k,v]) => {
    const key = prefix + k;
    return [[code(key), schema.required?.includes(k) ? 'yes' : 'no', v.enum?.join(', ') ?? (v.items ? 'array of ' + v.items.type : v.type), v.description ?? ''],
      ...fields(v.items ?? v, key + (v.items ? '[].' : '.'))];
  });
}
page('mcp', [...bankTools({}), ...squareTools({}), ...agentTools({now:null})].map(t => {
  const rows = fields(t.inputSchema);
  if (!examples[t.name] || t.inputSchema.required?.some(k => !(k in examples[t.name]))) throw Error('Add example for ' + t.name);
  return ['### ' + t.name + ' (' + t.scope + ')', t.description, code(JSON.stringify(examples[t.name])),
    rows.length ? table(['Field','Required','Type or choices','Meaning'],rows) : 'No fields.'].join('\n\n');
}).join('\n\n'));

const cli = read('bin/tensorsquare');
const help = Object.fromEntries([...cli.split('usage() {')[1].split('\nEOF')[0].matchAll(/^  (\S+) +(.+)$/gm)].map(m => m.slice(1)));
help.backups = 'List backups.'; help.help = 'Print usage.';
page('command-line', table(['Command','Use'], [...cli.split('usage() {')[1].matchAll(/^  ([\w|-]+)\) /gm)].map(([,cmd]) => {
  const use = help[cmd.split('|')[0]];
  if (!use) throw Error(cmd);
  return [code(cmd),use.replaceAll('<','&lt;')];
})));

const config = read('install.sh').split('cat > "$CONFIG.tmp" <<EOC\n')[1].split('\nEOC')[0];
const env = Object.fromEntries([...config.matchAll(/^(TS_\w+)=(.*)$/gm)].map(m => m.slice(1)));
const uses = {
  TS_DATA:'Absolute data directory', TS_PORT:'Browser and agent port', TS_BOT_PORT:'Separate bot port',
  TS_HOST:'Written but ignored by both listeners', TS_PUBLIC_ORIGIN:'External browser origin and MCP host',
  TS_BOT_ORIGIN:'Additional MCP host', TS_TRANSCRIBE:'Recording transcriber executable', TS_UPDATE_URL:'Signed notice location',
  TS_DEMO_PORT:'Demo port (7790)', TS_BACKUP_KEY:'Key file override for verify and restore', TS_SOURCE:'Fallback upgrade folder'
};
const settings = new SettingsStore({kept:(_key,_tables,fn)=>fn(),all:()=>[]}).all();
page('configuration', table(['Variable','Installer template','Use'], [...new Set([...Object.keys(env),...Object.keys(uses)])].map(k => {
  if (!uses[k]) throw Error(k);
  return [code(k),code(env[k] ?? 'optional'),uses[k]];
})) + '\n\n## In the database\n\n' + table(['Setting','Initial value'], Object.entries(settings).map(([k,v]) => [code(k),code(k === 'timeZone' ? 'host time zone' : JSON.stringify(v))])));
