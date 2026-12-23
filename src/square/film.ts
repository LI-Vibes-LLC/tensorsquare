// A short silent film for a page: an MP4 that is read box by box before it is kept. What it says about its own making is emptied, and one with sound, or in a form that not every browser plays, is refused.
import { UserError } from '../core/util.ts';

/** The boxes that say how to play it, and in which other box each of them may stand. Every other one is a note: emptied in its place, so that nothing after it moves. */
const PLACE = new Map(Object.entries({
  '': 'ftyp styp moov moof mdat sidx mfra', moov: 'mvhd trak mvex', trak: 'tkhd edts mdia', edts: 'elst', mdia: 'mdhd hdlr minf', minf: 'vmhd nmhd dinf stbl', dinf: 'dref',
  stbl: 'stsd stts stss stsc stsz stz2 stco co64 ctts cslg', mvex: 'mehd trex', moof: 'mfhd traf', traf: 'tfhd tfdt trun', mfra: 'tfra mfro',
}).map(([k, v]) => [k, new Set(v.split(' '))]));
/** The same for what may stand behind the name of the codec, and the only words a file may use for what kind it is. */
const CODEC = new Set(['avcC', 'colr', 'pasp', 'btrt']), BRANDS = /^(iso[m2-9]|avc1|mp4[12]|dash|msdh|msix|cmfc|M4V |qt {2})$/;
const bad = (why: string) => new UserError(why, 415);

/** The same film without its notes, and how long it is. `drawn`: the bytes of the pictures themselves. `rest`: all the others. */
export function silent(film: Buffer): { film: Buffer; secs: number; drawn: Buffer; rest: Buffer } {
  const b = Buffer.from(film), CUT = 'That film is cut off or damaged.', drawn: Buffer[] = [], rest: Buffer[] = [], word = (at: number) => b.toString('latin1', at, at + 4), clear = (from: number, to: number) => { if (to > from) b.fill(0, from, to); };
  const note = (at: number, end: number) => { b.write('free', at + 4, 'latin1'); clear(at + 8, end); };
  let tracks = 0, films = 0, codecs = 0, scale = 0, told = 0, usual = 0, own = 0, played = 0, kept = 0;
  const walk = (from: number, to: number, inside: string): void => {
    for (let at = from; at < to;) {
      if (at + 8 > to) throw bad(CUT);
      let size = b.readUInt32BE(at), head = 8;
      const type = word(at + 4);
      if (size === 1) {
        if (at + 16 > to) throw bad(CUT);
        size = Number(b.readBigUInt64BE(at + 8));
        head = 16;
      } else if (size === 0) size = to - at; // up to the end
      const end = at + size, p = at + head, need = (n: number) => { if (p + n > end) throw bad(CUT); };
      if (size < head || end > to) throw bad(CUT);
      if (!inside && at === 0 && type !== 'ftyp') throw bad('That is not an MP4.');
      if (!PLACE.get(inside)!.has(type)) {
        b.write('free', at + 4, 'latin1');
        clear(p, end);
      } else if (PLACE.has(type)) {
        if (type === 'trak') tracks++;
        walk(p, end, type);
      } else if (type === 'mdat') {
        rest.push(b.subarray(kept, p));
        drawn.push(b.subarray(p, end));
        kept = end;
      } else if (type === 'ftyp' || type === 'styp') {
        for (let i = p; i + 4 <= end; i += 4) if (i !== p + 4 && !BRANDS.test(word(i))) b.write('isom', i, 'latin1');
        clear(end - ((end - p) % 4), end);
        clear(p + 4, Math.min(p + 6, end));
      } else if (type === 'mvhd' || type === 'tkhd' || type === 'mdhd') {
        need(24);
        const long = b[p] === 1, q = p + (long ? 20 : 12), d = q + (type === 'tkhd' ? 8 : 4) + (long ? 8 : 4);
        need(d + { mvhd: 80, tkhd: 60, mdhd: 4 }[type] - p);
        // When it was made, and the spare room.
        clear(p + 4, q);
        for (const [x, y] of { mvhd: [[d + 6, d + 16], [d + 52, d + 76], [d + 80, end]], tkhd: [[q + 4, q + 8], [d, d + 8], [d + 14, d + 16], [d + 60, end]], mdhd: [[d + 2, end]] }[type] as [number, number][]) clear(x, y);
        if (type === 'mdhd') {
          scale = b.readUInt32BE(q);
          told = long ? Number(b.readBigUInt64BE(q + 4)) : b.readUInt32BE(q + 4);
        }
      } else if (type === 'hdlr') {
        need(24);
        const kind = word(p + 8);
        if (kind === 'soun') throw bad('It has a sound track. A loop on a page is silent.');
        if (kind === 'vide') films++;
        else throw bad('It holds something else than one film.');
        // The name of the program that wrote it.
        clear(p + 4, p + 8);
        clear(p + 12, end);
      } else if (type === 'vmhd' || type === 'nmhd') clear(p + (type === 'vmhd' ? 12 : 4), end);
      else if (type === 'dref') {
        // Where the film lay on the computer it was made on.
        for (let q = p + 8; q < end;) {
          const n = q + 12 <= end ? b.readUInt32BE(q) : 0;
          if (n < 12 || q + n > end) throw bad(CUT);
          if (!/^ur[ln] $/.test(word(q + 4))) b.write('url ', q + 4, 'latin1');
          clear(q + 12, q + n);
          q += n;
        }
      } else if (type === 'stsd') {
        need(16);
        if (b.readUInt32BE(p + 4) !== 1 || !/^avc[13]$/.test(word(p + 12))) throw bad('Not every browser plays that kind of film. Save it as MP4 with H.264.');
        need(94);
        codecs++;
        const last = p + 8 + b.readUInt32BE(p + 8);
        if (last < p + 94 || last > end) throw bad(CUT);
        // Spare room, and 32 letters in which a program may leave its name.
        for (const [x, y] of [[16, 22], [28, 40], [52, 56], [58, 90]] as const) clear(p + x, p + y);
        clear(last, end);
        for (let q = p + 94; q < last;) {
          const n = q + 8 <= last ? b.readUInt32BE(q) : 0;
          if (n < 8 || q + n > last) { clear(q, last); break; }
          // Colours as numbers stay. A colour profile names the screen it was made for.
          if (!CODEC.has(word(q + 4)) || (word(q + 4) === 'colr' && !/^ncl[xc]$/.test(word(q + 8)))) note(q, q + n);
          q += n;
        }
      } else if (type === 'trex') {
        need(24);
        usual = b.readUInt32BE(p + 12);
      } else if (type === 'tfhd') {
        need(8);
        const flags = b.readUInt32BE(p) & 0xffffff, d = p + 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
        if (flags & 8 && d + 4 > end) throw bad(CUT);
        own = flags & 8 ? b.readUInt32BE(d) : usual;
      } else if (type === 'trun') {
        need(8);
        const flags = b.readUInt32BE(p) & 0xffffff, n = b.readUInt32BE(p + 4), each = [0x100, 0x200, 0x400, 0x800].filter((f) => flags & f).length * 4, first = p + 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
        if (first + n * each > end) throw bad(CUT);
        if (flags & 0x100) for (let i = 0; i < n; i++) played += b.readUInt32BE(first + i * each);
        else played += n * own;
      }
      at = end;
    }
  };
  walk(0, b.length, '');
  if (tracks !== 1 || films !== 1 || codecs !== 1 || !scale) throw bad('It holds something else than one film.');
  // One that was recorded in pieces says its length only by its pieces.
  const secs = (played || told) / scale, gap = Buffer.alloc(1), all = (l: Buffer[]) => Buffer.concat(l.flatMap((x) => [x, gap]));
  if (!(secs > 0)) throw bad(CUT);
  return { film: b, secs, drawn: all(drawn), rest: all([...rest, b.subarray(kept)]) };
}
/** Words that stand in a file as plain letters, for a look at them. It is no web page, so a "<" in it begins no tag. */
export const wordsIn = (b: Buffer): string => (b.toString('latin1').match(/[\x20-\x7e]{6,}/g) ?? []).join('\n').replaceAll('<', ' ');
