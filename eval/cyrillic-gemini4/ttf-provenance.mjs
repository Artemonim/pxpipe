import { formatCodepoint } from './config.mjs';

function fail(message) {
  throw new Error(`[ttf-provenance] ${message}`);
}

export class TrueTypeFont {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.tables = new Map();
    this.glyphCache = new Map();
    this.readTableDirectory();
    this.readMetrics();
    this.readLoca();
    this.cmap = this.readCmap();
  }

  ensure(offset, length, label) {
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0 || offset + length > this.view.byteLength) {
      fail(`${label} is out of bounds (offset=${offset}, length=${length}, file=${this.view.byteLength})`);
    }
  }

  u16(offset) {
    this.ensure(offset, 2, 'uint16 read');
    return this.view.getUint16(offset, false);
  }

  i16(offset) {
    this.ensure(offset, 2, 'int16 read');
    return this.view.getInt16(offset, false);
  }

  u32(offset) {
    this.ensure(offset, 4, 'uint32 read');
    return this.view.getUint32(offset, false);
  }

  tag(offset) {
    this.ensure(offset, 4, 'table tag read');
    return String.fromCharCode(
      this.view.getUint8(offset),
      this.view.getUint8(offset + 1),
      this.view.getUint8(offset + 2),
      this.view.getUint8(offset + 3),
    );
  }

  readTableDirectory() {
    this.ensure(0, 12, 'sfnt header');
    const version = this.u32(0);
    if (version !== 0x00010000 && version !== 0x74727565) {
      fail(`unsupported sfnt version 0x${version.toString(16)}; expected a TrueType outline font`);
    }
    const count = this.u16(4);
    this.ensure(12, count * 16, 'table directory');
    for (let i = 0; i < count; i++) {
      const record = 12 + i * 16;
      const tag = this.tag(record);
      const offset = this.u32(record + 8);
      const length = this.u32(record + 12);
      this.ensure(offset, length, `table ${tag}`);
      if (this.tables.has(tag)) fail(`duplicate table ${tag}`);
      this.tables.set(tag, { offset, length });
    }
  }

  table(tag) {
    const table = this.tables.get(tag);
    if (!table) fail(`required table ${tag} is missing`);
    return table;
  }

  readMetrics() {
    const head = this.table('head');
    const maxp = this.table('maxp');
    const hhea = this.table('hhea');
    if (head.length < 54) fail('head table is shorter than 54 bytes');
    if (maxp.length < 6) fail('maxp table is shorter than 6 bytes');
    if (hhea.length < 36) fail('hhea table is shorter than 36 bytes');
    this.unitsPerEm = this.u16(head.offset + 18);
    this.indexToLocFormat = this.i16(head.offset + 50);
    this.numGlyphs = this.u16(maxp.offset + 4);
    this.numberOfHMetrics = this.u16(hhea.offset + 34);
    if (this.unitsPerEm <= 0) fail(`invalid unitsPerEm=${this.unitsPerEm}`);
    if (this.numGlyphs <= 1) fail(`invalid numGlyphs=${this.numGlyphs}`);
    if (this.indexToLocFormat !== 0 && this.indexToLocFormat !== 1) {
      fail(`unsupported indexToLocFormat=${this.indexToLocFormat}`);
    }
    if (this.numberOfHMetrics <= 0 || this.numberOfHMetrics > this.numGlyphs) {
      fail(`invalid numberOfHMetrics=${this.numberOfHMetrics}`);
    }
    this.hmtx = this.table('hmtx');
    if (this.hmtx.length < this.numberOfHMetrics * 4) fail('hmtx table is truncated');
  }

  readLoca() {
    const loca = this.table('loca');
    this.glyf = this.table('glyf');
    const entrySize = this.indexToLocFormat === 0 ? 2 : 4;
    if (loca.length < (this.numGlyphs + 1) * entrySize) fail('loca table is truncated');
    this.loca = new Uint32Array(this.numGlyphs + 1);
    for (let gid = 0; gid <= this.numGlyphs; gid++) {
      const at = loca.offset + gid * entrySize;
      const value = this.indexToLocFormat === 0 ? this.u16(at) * 2 : this.u32(at);
      if (value > this.glyf.length) fail(`loca[${gid}]=${value} exceeds glyf length ${this.glyf.length}`);
      if (gid > 0 && value < this.loca[gid - 1]) fail(`loca offsets decrease at glyph ${gid}`);
      this.loca[gid] = value;
    }
  }

  parseCmap4(offset) {
    const length = this.u16(offset + 2);
    const segCount = this.u16(offset + 6) / 2;
    if (!Number.isInteger(segCount) || segCount <= 0) fail(`cmap format 4 has invalid segCount at ${offset}`);
    this.ensure(offset, length, 'cmap format 4 subtable');
    if (length < 16 + segCount * 8) fail('cmap format 4 subtable is truncated');
    const endCodes = offset + 14;
    const startCodes = offset + 16 + segCount * 2;
    const deltas = offset + 16 + segCount * 4;
    const rangeOffsets = offset + 16 + segCount * 6;
    const map = new Map();
    for (let segment = 0; segment < segCount; segment++) {
      const end = this.u16(endCodes + segment * 2);
      const start = this.u16(startCodes + segment * 2);
      const delta = this.i16(deltas + segment * 2);
      const rangeOffset = this.u16(rangeOffsets + segment * 2);
      if (start > end) fail(`cmap format 4 segment ${segment} has start > end`);
      for (let cp = start; cp <= end; cp++) {
        if (cp === 0xffff) continue;
        let gid;
        if (rangeOffset === 0) {
          gid = (cp + delta) & 0xffff;
        } else {
          const glyphAt = rangeOffsets + segment * 2 + rangeOffset + (cp - start) * 2;
          if (glyphAt + 2 > offset + length) fail(`cmap format 4 glyph index is outside subtable for ${formatCodepoint(cp)}`);
          gid = this.u16(glyphAt);
          if (gid !== 0) gid = (gid + delta) & 0xffff;
        }
        map.set(cp, gid);
      }
    }
    return map;
  }

  parseCmap12(offset) {
    const length = this.u32(offset + 4);
    const groups = this.u32(offset + 12);
    this.ensure(offset, length, 'cmap format 12 subtable');
    if (length < 16 + groups * 12) fail('cmap format 12 subtable is truncated');
    const map = new Map();
    for (let group = 0; group < groups; group++) {
      const at = offset + 16 + group * 12;
      const start = this.u32(at);
      const end = this.u32(at + 4);
      const startGid = this.u32(at + 8);
      if (start > end || end > 0x10ffff) fail(`cmap format 12 group ${group} has invalid range ${start}..${end}`);
      if (startGid + (end - start) > 0xffffffff) fail(`cmap format 12 group ${group} overflows glyph IDs`);
      for (let cp = start; cp <= end; cp++) map.set(cp, startGid + cp - start);
    }
    return map;
  }

  readCmap() {
    const cmap = this.table('cmap');
    if (cmap.length < 4) fail('cmap table is truncated');
    const records = this.u16(cmap.offset + 2);
    this.ensure(cmap.offset, 4 + records * 8, 'cmap encoding records');
    const candidates = [];
    const formatsSeen = new Set();
    for (let i = 0; i < records; i++) {
      const at = cmap.offset + 4 + i * 8;
      const platformId = this.u16(at);
      const encodingId = this.u16(at + 2);
      const relative = this.u32(at + 4);
      const offset = cmap.offset + relative;
      this.ensure(offset, 2, `cmap subtable ${i}`);
      if (offset < cmap.offset || offset >= cmap.offset + cmap.length) fail(`cmap subtable ${i} is outside cmap table`);
      const format = this.u16(offset);
      formatsSeen.add(format);
      let map;
      if (format === 4) map = this.parseCmap4(offset);
      else if (format === 12) map = this.parseCmap12(offset);
      else continue;
      candidates.push({ map, format, platformId, encodingId, offset });
    }
    if (candidates.length === 0) fail(`no cmap format 4 or 12 subtable found; formats=${[...formatsSeen].join(',')}`);
    candidates.sort((a, b) => b.map.size - a.map.size || Number(b.format === 12) - Number(a.format === 12));
    const selected = candidates[0];
    for (const [cp, gid] of selected.map) {
      if (gid >= this.numGlyphs) fail(`cmap maps ${formatCodepoint(cp)} to invalid glyph ${gid}/${this.numGlyphs}`);
    }
    return {
      map: selected.map,
      format: selected.format,
      platformId: selected.platformId,
      encodingId: selected.encodingId,
      formatsSeen: [...formatsSeen].sort((a, b) => a - b),
    };
  }

  glyphId(cp) {
    return this.cmap.map.get(cp) ?? 0;
  }

  advanceWidth(gid) {
    if (!Number.isInteger(gid) || gid <= 0 || gid >= this.numGlyphs) fail(`invalid glyph ID ${gid}`);
    const metric = Math.min(gid, this.numberOfHMetrics - 1);
    return this.u16(this.hmtx.offset + metric * 4);
  }

  glyphInfo(gid, ancestry = new Set()) {
    if (!Number.isInteger(gid) || gid < 0 || gid >= this.numGlyphs) fail(`invalid glyph ID ${gid}`);
    if (this.glyphCache.has(gid)) return this.glyphCache.get(gid);
    if (ancestry.has(gid)) fail(`composite glyph cycle includes glyph ${gid}`);
    const nextAncestry = new Set(ancestry);
    nextAncestry.add(gid);
    const start = this.glyf.offset + this.loca[gid];
    const end = this.glyf.offset + this.loca[gid + 1];
    if (start === end) {
      const empty = { glyphId: gid, byteLength: 0, kind: 'empty', contourCount: 0, componentGlyphIds: [] };
      this.glyphCache.set(gid, empty);
      return empty;
    }
    if (end - start < 10) fail(`glyph ${gid} is shorter than its 10-byte header`);
    const numberOfContours = this.i16(start);
    let info;
    if (numberOfContours >= 0) {
      this.validateSimpleGlyph(gid, start, end, numberOfContours);
      info = { glyphId: gid, byteLength: end - start, kind: 'simple', contourCount: numberOfContours, componentGlyphIds: [] };
    } else {
      info = this.readCompositeGlyph(gid, start, end, nextAncestry);
    }
    this.glyphCache.set(gid, info);
    return info;
  }

  validateSimpleGlyph(gid, start, end, contourCount) {
    if (contourCount === 0) return;
    const endPoints = start + 10;
    if (endPoints + contourCount * 2 + 2 > end) fail(`glyph ${gid} has truncated contour endpoints`);
    let previous = -1;
    for (let i = 0; i < contourCount; i++) {
      const point = this.u16(endPoints + i * 2);
      if (point <= previous) fail(`glyph ${gid} has non-increasing contour endpoint ${point} after ${previous}`);
      previous = point;
    }
    const pointCount = previous + 1;
    if (pointCount <= 0) fail(`glyph ${gid} has contours but no points`);
    const instructionLengthAt = endPoints + contourCount * 2;
    const instructionLength = this.u16(instructionLengthAt);
    let at = instructionLengthAt + 2 + instructionLength;
    if (at > end) fail(`glyph ${gid} has truncated instructions`);
    const flags = [];
    while (flags.length < pointCount) {
      if (at >= end) fail(`glyph ${gid} has truncated point flags`);
      const flag = this.view.getUint8(at++);
      flags.push(flag);
      if ((flag & 0x08) !== 0) {
        if (at >= end) fail(`glyph ${gid} has a truncated flag repeat`);
        const repeat = this.view.getUint8(at++);
        if (flags.length + repeat > pointCount) fail(`glyph ${gid} flag repeat exceeds point count`);
        for (let i = 0; i < repeat; i++) flags.push(flag);
      }
    }
    for (const flag of flags) {
      if ((flag & 0x02) !== 0) at += 1;
      else if ((flag & 0x10) === 0) at += 2;
    }
    for (const flag of flags) {
      if ((flag & 0x04) !== 0) at += 1;
      else if ((flag & 0x20) === 0) at += 2;
    }
    if (at > end) fail(`glyph ${gid} has truncated point coordinates`);
  }

  readCompositeGlyph(gid, start, end, ancestry) {
    let at = start + 10;
    const componentGlyphIds = [];
    let contourCount = 0;
    while (true) {
      if (at + 4 > end) fail(`composite glyph ${gid} has a truncated component`);
      const flags = this.u16(at);
      const componentGid = this.u16(at + 2);
      at += 4;
      at += (flags & 0x0001) !== 0 ? 4 : 2;
      if ((flags & 0x0008) !== 0) at += 2;
      else if ((flags & 0x0040) !== 0) at += 4;
      else if ((flags & 0x0080) !== 0) at += 8;
      if (at > end) fail(`composite glyph ${gid} has truncated arguments or transform`);
      if (componentGid >= this.numGlyphs) fail(`composite glyph ${gid} references invalid component ${componentGid}`);
      const component = this.glyphInfo(componentGid, ancestry);
      componentGlyphIds.push(componentGid);
      contourCount += component.contourCount;
      if ((flags & 0x0020) === 0) break;
    }
    return {
      glyphId: gid,
      byteLength: end - start,
      kind: 'composite',
      contourCount,
      componentGlyphIds,
    };
  }
}
