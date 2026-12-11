import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  adc, begin, boot, calibration, end, EPOCH, frame, kind, sync
} from './bench.mjs';
import { HEADER } from '../wire/frame.mjs';

/**
 * Build one deterministic acquisition split across three recorded volumes:
 *
 *   vol-a  logical [0, cutA)                 ends inside dark41 ADC payload
 *   vol-b  logical [bStart, bEnd)            rewrites vol-a tail identically
 *          overlap [bStart, cutA) is a consistent duplicate (two sources)
 *   vol-c  logical [cStart, total)          overlaps vol-b on [cStart, bEnd)
 *          but its copy of the light42a ADC byte differs (conflict)
 *
 * Cycle 7:41 crosses the vol-a/vol-b seam and stays fully usable; cycle 7:42
 * is tainted by the conflicting overlap; cycle 7:43 lies after the conflict
 * and is independently confirmed. `reference.capture` is the undisputed clean
 * logical stream.
 */
export function buildVolumeBench() {
  const pieces = [];
  let cursor = 0;
  function add(name, buffer) {
    const piece = { name, buffer, offset: cursor, end: cursor + buffer.length };
    pieces.push(piece);
    cursor += buffer.length;
    return piece;
  }

  add('boot', frame(kind.boot, 0, 0, boot()));
  add('sync', frame(kind.sync, 1, 1, sync(EPOCH, 250)));
  add('begin41', frame(kind.begin, 2, 2, begin(41, 1, 1000, 3, 2)));
  add('dark41', frame(kind.adc, 3, 3, adc(41, 0, [10, 10, 10])));
  add('light41a', frame(kind.adc, 4, 4, adc(41, 1, [30, 15, 35])));
  add('light41b', frame(kind.adc, 5, 5, adc(41, 2, [30, 15, 35])));
  add('seal41', frame(kind.seal, 6, 6, end(41)));
  add('begin42', frame(kind.begin, 7, 7, begin(42, 1, 1000, 3, 2)));
  add('dark42', frame(kind.adc, 8, 8, adc(42, 0, [10, 10, 10])));
  const light42a = add('light42a', frame(kind.adc, 9, 9, adc(42, 1, [30, 15, 35])));
  add('light42b', frame(kind.adc, 10, 10, adc(42, 2, [30, 15, 35])));
  add('seal42', frame(kind.seal, 11, 11, end(42)));
  add('begin43', frame(kind.begin, 12, 12, begin(43, 1, 1000, 3, 2)));
  add('dark43', frame(kind.adc, 13, 13, adc(43, 0, [10, 10, 10])));
  add('light43a', frame(kind.adc, 14, 14, adc(43, 1, [30, 15, 35])));
  add('light43b', frame(kind.adc, 15, 15, adc(43, 2, [30, 15, 35])));
  add('seal43', frame(kind.seal, 16, 16, end(43)));
  add('shutdown', frame(kind.shutdown, 17, 17));

  const clean = Buffer.concat(pieces.map(piece => piece.buffer));
  const byName = Object.fromEntries(pieces.map(piece => [piece.name, piece]));

  // Seven bytes into the dark41 payload: the volume ends mid-ADC-frame.
  const cutA = byName.dark41.offset + HEADER + 7;
  const duplicateOverlap = 40;
  const bStart = cutA - duplicateOverlap;
  const cStart = light42a.offset;
  const bEnd = light42a.end + 4; // also swallow the next frame's magic bytes

  const volA = Buffer.from(clean.subarray(0, cutA));
  const volB = Buffer.from(clean.subarray(bStart, bEnd));
  const volC = Buffer.from(clean.subarray(cStart));
  // Flip the low byte of the second ADC reading of light42a in volume C only.
  const conflictLogical = light42a.offset + HEADER + 6 + 2;
  const conflictInC = conflictLogical - cStart;
  volC[conflictInC] ^= 0xff;

  const manifest = {
    schema: 1,
    acquisition: 'station-trace-volume-bench',
    volumes: [
      { id: 'vol-a', path: 'volumes/vol-a.bin', logicalStart: 0, length: volA.length },
      { id: 'vol-b', path: 'volumes/vol-b.bin', logicalStart: bStart, length: volB.length },
      { id: 'vol-c', path: 'volumes/vol-c.bin', logicalStart: cStart, length: volC.length }
    ]
  };

  return {
    clean,
    manifest,
    files: {
      'volumes/vol-a.bin': volA,
      'volumes/vol-b.bin': volB,
      'volumes/vol-c.bin': volC
    },
    layout: {
      total: clean.length,
      cutA,
      bStart,
      bEnd,
      cStart,
      duplicateRange: { offset: bStart, end: cutA },
      conflictRange: { offset: cStart, end: bEnd },
      conflictLogicalByte: conflictLogical,
      frames: Object.fromEntries(pieces.map(piece => [piece.name, { offset: piece.offset, end: piece.end }]))
    }
  };
}

export function writeVolumeBench(folder) {
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(folder, 'volumes'), { recursive: true });
  const bench = buildVolumeBench();
  writeFileSync(join(folder, 'reference.capture'), bench.clean);
  writeFileSync(join(folder, 'bench-calibration.json'), JSON.stringify(calibration()) + '\n');
  for (const [relative, bytes] of Object.entries(bench.files)) {
    writeFileSync(join(folder, relative), bytes);
  }
  const manifestPath = join(folder, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(bench.manifest, null, 2) + '\n');
  return {
    folder,
    manifestPath,
    calibrationPath: join(folder, 'bench-calibration.json'),
    referencePath: join(folder, 'reference.capture'),
    volumePaths: {
      'vol-a': join(folder, 'volumes', 'vol-a.bin'),
      'vol-b': join(folder, 'volumes', 'vol-b.bin'),
      'vol-c': join(folder, 'volumes', 'vol-c.bin')
    },
    layout: bench.layout
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3) {
    process.stderr.write('Provide one destination directory for the synthetic volume set.\n');
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(writeVolumeBench(process.argv[2])));
  }
}
