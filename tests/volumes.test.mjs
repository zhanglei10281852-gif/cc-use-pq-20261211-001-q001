import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { scan, verify } from '../case/workflow.mjs';
import { audit, explain, report } from '../case/views.mjs';
import { compare } from '../case/compare.mjs';
import { witnessCycle, witnessVolumeCycle } from '../case/witness.mjs';
import { history, lastCheckpoint } from '../case/checkpoints.mjs';
import { buildLogicalPlan, scanLogical, sliceLogical } from '../wire/logical.mjs';
import { parseVolumeManifest } from '../case/volumes.mjs';
import { buildVolumeBench, writeVolumeBench } from '../samples/volumes-bench.mjs';
import { buildCategoryStream } from '../samples/category-bench.mjs';
import { calibration } from '../samples/bench.mjs';

const cliFile = fileURLToPath(new URL('../bin/station-trace.mjs', import.meta.url));

function workstation(t) {
  const folder = mkdtempSync(join(tmpdir(), 'station-volumes-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const inputs = writeVolumeBench(folder);
  const casePath = join(folder, 'volume.case');
  return { folder, casePath, ...inputs };
}

function cli(...args) {
  return spawnSync(process.execPath, [cliFile, ...args], { encoding: 'utf8' });
}

function run(...args) {
  const result = cli(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

const volumeArgs = job => ['--manifest', job.manifestPath, '--calibration', job.calibrationPath, '--case', job.casePath];

function writeManifest(folder, volumes, name = 'manifest.json') {
  const manifestPath = join(folder, name);
  writeFileSync(manifestPath, JSON.stringify({ schema: 1, volumes }, null, 2) + '\n');
  return manifestPath;
}

test('logical plan dedups identical overlaps and isolates conflicts and absent ranges', () => {
  const bytes = Buffer.from('0123456789ABCDEF');
  const entries = [
    { id: 'a', logicalStart: 0, physicalStart: 0, length: 12, bytes: bytes.subarray(0, 12), present: true, sha256: null },
    { id: 'b', logicalStart: 8, physicalStart: 0, length: 8, bytes: bytes.subarray(8, 16), present: true, sha256: null },
    { id: 'c', logicalStart: 20, physicalStart: 0, length: 4, bytes: null, present: false, sha256: null }
  ];
  const plan = buildLogicalPlan(entries);
  assert.equal(plan.length, 24);
  const overlap = plan.overlaps[0];
  assert.deepEqual([overlap.offset, overlap.end], [8, 12]);
  assert.deepEqual(overlap.sources.map(ref => ref.volumeId), ['a', 'b']);
  assert.equal(overlap.digest, createHash('sha256').update(bytes.subarray(8, 12)).digest('hex'));

  const conflicting = buildLogicalPlan([
    { id: 'a', logicalStart: 0, physicalStart: 0, length: 8, bytes: Buffer.from('00000000'), present: true },
    { id: 'b', logicalStart: 0, physicalStart: 0, length: 8, bytes: Buffer.from('01000000'), present: true }
  ]);
  assert.equal(conflicting.segments[0].status, 'conflict');
  assert.equal(conflicting.conflicts.length, 1);
  assert.notEqual(conflicting.conflicts[0].sources[0].digest, conflicting.conflicts[0].sources[1].digest);
  assert.throws(() => sliceLogical(conflicting, 0, 8), /conflicting/);

  const gaps = buildLogicalPlan([
    { id: 'a', logicalStart: 0, physicalStart: 0, length: 4, bytes: Buffer.from('abcd'), present: true },
    { id: 'ghost', logicalStart: 10, physicalStart: 0, length: 4, bytes: null, present: false, sha256: null },
    { id: 'b', logicalStart: 16, physicalStart: 0, length: 4, bytes: Buffer.from('wxyz'), present: true }
  ]);
  const kinds = gaps.segments.map(segment => segment.status + ':' + (segment.cause ?? ''));
  assert.deepEqual(kinds, [
    'ok:',
    'gap:storage-gap',
    'gap:missing-volume',
    'gap:storage-gap',
    'ok:'
  ]);
  const events = [...scanLogical(gaps)];
  assert.deepEqual(events.map(event => [event.type, event.offset, event.end]), [
    ['discarded-bytes', 0, 4],
    ['storage-gap', 4, 10],
    ['missing-volume', 10, 14],
    ['storage-gap', 14, 16],
    ['discarded-bytes', 16, 20]
  ]);
  assert.equal(events[1].type, 'storage-gap');
  assert.deepEqual(events[2].volumeIds, ['ghost']);
});

test('ordered volume handover across a generation yields the same usable reading as one clean capture', t => {
  const job = workstation(t);
  const first = run('scan', ...volumeArgs(job), '--limit', '4');
  assert.equal(first.generation, 1);
  assert.equal(first.complete, false);
  assert.equal(first.events, 4);
  assert.equal(first.bytesExamined, 140);
  assert.equal(first.input, 'volumes');

  const midway = run('report', '--case', job.casePath);
  assert.deepEqual(midway.openWindow, {
    key: '7:41', beginOffset: 68, passesObserved: 1, passesExpected: 3
  });
  assert.equal(midway.volumes.overlaps.length, 1);
  assert.equal(midway.volumes.conflicts.length, 0);

  const partialWitness = run('witness', '--case', job.casePath, '--manifest', job.manifestPath, '--cycle', '7:41');
  assert.deepEqual(partialWitness.points.map(point => point.role), ['begin', 'dark']);
  const darkTrace = partialWitness.points[1].source.volumeTraces.map(trace => trace.volumeId);
  assert.deepEqual(darkTrace, ['vol-a', 'vol-b']);

  const done = run('scan', ...volumeArgs(job));
  assert.equal(done.generation, 2);
  assert.equal(done.complete, true);
  assert.equal(done.events, 18);
  assert.equal(done.volumes.overlaps, 1);
  assert.equal(done.volumes.conflicts, 1);

  const finalReport = run('report', '--case', job.casePath);
  assert.deepEqual(finalReport.cycles.map(cycle => [cycle.key, cycle.status, cycle.reason]), [
    ['7:41', 'usable', 'sealed'],
    ['7:42', 'interrupted', 'overlap-conflict'],
    ['7:43', 'usable', 'sealed']
  ]);
  assert.deepEqual(finalReport.cycles[0].value, { dissolvedProxy: 20, scatteringProxy: 5 });
  assert.deepEqual(finalReport.cycles[2].value, { dissolvedProxy: 20, scatteringProxy: 5 });
  assert.equal(finalReport.cycles[0].durationTicks, 4);

  // Historical generation keeps its open-window conclusion.
  assert.deepEqual(run('report', '--case', job.casePath, '--generation', '1'), midway);
  assert.equal(run('verify', ...volumeArgs(job)).checkpoint, done.checkpoint);

  // A clean single-file scan of the undisputed logical stream agrees on the
  // cross-seam window and on the post-conflict independently confirmed window.
  const referenceCase = join(job.folder, 'reference.case');
  const reference = scan({
    casePath: referenceCase,
    capturePath: job.referencePath,
    calibrationPath: job.calibrationPath
  });
  assert.equal(reference.complete, true);
  const referenceReport = report(lastCheckpoint(referenceCase));
  const byKey = new Map(referenceReport.cycles.map(cycle => [cycle.key, cycle]));
  for (const key of ['7:41', '7:43']) {
    const volumeCycle = finalReport.cycles.find(cycle => cycle.key === key);
    const cleanCycle = byKey.get(key);
    assert.equal(volumeCycle.status, cleanCycle.status);
    assert.deepEqual(volumeCycle.value, cleanCycle.value);
    assert.deepEqual(volumeCycle.flags, cleanCycle.flags);
    assert.equal(volumeCycle.beginOffset, cleanCycle.beginOffset);
    assert.equal(volumeCycle.endOffset, cleanCycle.endOffset);
  }
  // The conflicted window is the only divergence from the clean reference.
  assert.equal(byKey.get('7:42').status, 'usable');

  // A fresh full volume case reproduces the segmented report exactly.
  const wholeCase = join(job.folder, 'whole.case');
  run('scan', '--manifest', job.manifestPath, '--calibration', job.calibrationPath, '--case', wholeCase);
  assert.deepEqual(run('report', '--case', wholeCase), finalReport);
});

test('an all-consistent volume layout is report-equivalent to one continuous capture', t => {
  const job = workstation(t);
  const bench = buildVolumeBench();
  const folder = join(job.folder, 'clean-volumes');
  mkdirSync(folder, { recursive: true });
  const clean = bench.clean;
  const slices = [
    { id: 'cv-a', path: 'cv-a.bin', logicalStart: 0, bytes: clean.subarray(0, 131) },
    { id: 'cv-b', path: 'cv-b.bin', logicalStart: 91, bytes: clean.subarray(91, 312) },
    { id: 'cv-c', path: 'cv-c.bin', logicalStart: 300, bytes: clean.subarray(300) }
  ];
  const volumes = slices.map(slice => {
    writeFileSync(join(folder, slice.path), slice.bytes);
    return { id: slice.id, path: slice.path, logicalStart: slice.logicalStart, length: slice.bytes.length };
  });
  const manifestPath = writeManifest(folder, volumes);
  const volumeCase = join(job.folder, 'clean-volume.case');
  scan({ casePath: volumeCase, manifestPath, calibrationPath: job.calibrationPath });
  const volumeReport = report(lastCheckpoint(volumeCase));

  const captureCase = join(job.folder, 'clean-capture.case');
  scan({ casePath: captureCase, capturePath: job.referencePath, calibrationPath: job.calibrationPath });
  const captureReport = report(lastCheckpoint(captureCase));

  assert.deepEqual(volumeReport.cycles, captureReport.cycles);
  assert.deepEqual(volumeReport.openWindow, captureReport.openWindow);
  assert.equal(volumeReport.device, captureReport.device);
  assert.equal(volumeReport.bytesExamined, captureReport.bytesExamined);
  assert.deepEqual(volumeReport.telemetry.outcomes, captureReport.telemetry.outcomes);
  assert.equal(volumeReport.telemetry.discardedBytes, 0);
  assert.equal(volumeReport.volumes.overlaps.length, 2);
  assert.equal(volumeReport.volumes.conflicts.length, 0);
  // Every overlap is traceable to exactly two volumes.
  for (const overlap of volumeReport.volumes.overlaps) {
    assert.equal(overlap.sources.length, 2);
    assert.match(overlap.digest, /^[0-9a-f]{64}$/);
  }
});

test('audit pages cover logical offsets once and expose conflict and break records', t => {
  const job = workstation(t);
  scan({ casePath: job.casePath, manifestPath: job.manifestPath, calibrationPath: job.calibrationPath });
  const entry = lastCheckpoint(job.casePath);
  let offset = 0;
  const events = [];
  do {
    const page = audit(entry, offset, 3);
    assert.equal(page.examinedEnd, job.layout.total);
    events.push(...page.events);
    offset = page.continuation;
  } while (offset !== null);
  assert.equal(events[0].offset, 0);
  assert.equal(events.at(-1).end, job.layout.total);
  for (let i = 1; i < events.length; i++) {
    assert.equal(events[i - 1].end, events[i].offset);
  }
  const conflict = events.find(event => event.type === 'overlap-conflict');
  assert.ok(conflict);
  assert.deepEqual([conflict.offset, conflict.end], [job.layout.conflictRange.offset, job.layout.conflictRange.end]);
  assert.equal(conflict.sources.length, 2);
  assert.notEqual(conflict.sources[0].digest, conflict.sources[1].digest);
  assert.equal(audit(entry, job.layout.conflictRange.offset, 1).events[0], conflict);
  assert.deepEqual(audit(entry, job.layout.total, 10).events, []);
  assert.throws(() => audit(entry, job.layout.total + 1, 3), /beyond/);
});

test('volume witness binds readings and anchors to the exact volume byte ranges', t => {
  const job = workstation(t);
  const done = scan({ casePath: job.casePath, manifestPath: job.manifestPath, calibrationPath: job.calibrationPath });
  const actual = run('witness', '--case', job.casePath, '--manifest', job.manifestPath, '--cycle', '7:41');
  assert.equal(actual.checkpoint, done.checkpoint);
  assert.equal(actual.source, 'volumes');
  assert.deepEqual(actual.points.map(point => point.role), ['begin', 'dark', 'light-1', 'light-2', 'closure']);

  const dark = actual.points[1];
  assert.equal(dark.evidence.offset, 104);
  assert.deepEqual(dark.source.packet.body.readings, [10, 10, 10]);
  assert.deepEqual(dark.source.volumeTraces.map(trace => trace.volumeId), ['vol-a', 'vol-b']);
  const volumeA = readFileSync(job.volumePaths['vol-a']);
  const traceA = dark.source.volumeTraces.find(trace => trace.volumeId === 'vol-a');
  assert.equal(traceA.hex, volumeA.subarray(traceA.physicalOffset, traceA.physicalEnd).toString('hex'));
  const volumeB = readFileSync(job.volumePaths['vol-b']);
  const traceB = dark.source.volumeTraces.find(trace => trace.volumeId === 'vol-b');
  assert.equal(traceB.hex, volumeB.subarray(traceB.physicalOffset, traceB.physicalEnd).toString('hex'));
  // The shared overlap bytes are identical in both physical copies.
  const overlapInA = volumeA.subarray(104, 131);
  const overlapInB = volumeB.subarray(13, 40); // logical [104,131) maps to B file [13,40)
  assert.ok(overlapInA.equals(overlapInB));
  assert.equal(actual.anchorSources[0].offset, 32);
  assert.deepEqual(actual.anchorSources[0].volumeTraces.map(trace => trace.volumeId), ['vol-a']);

  const conflicted = witnessVolumeCycle(lastCheckpoint(job.casePath), job.manifestPath, '7:42');
  assert.equal(conflicted.status, 'interrupted');
  assert.deepEqual(conflicted.points.map(point => point.role), ['begin', 'dark', 'closure']);
  const closureSource = conflicted.points.at(-1).source;
  assert.equal(closureSource.type, 'overlap-conflict');
  assert.equal(closureSource.hex, null);
  assert.equal(closureSource.sources.length, 2);

  const explained = explain(lastCheckpoint(job.casePath), '7:42');
  assert.equal(explained.summary.status, 'interrupted');
  assert.equal(explained.summary.reason, 'overlap-conflict');
  assert.equal(explained.evidence.passes.length, 1);

  const usableAfter = witnessVolumeCycle(lastCheckpoint(job.casePath), job.manifestPath, '7:43');
  assert.equal(usableAfter.status, 'usable');
  assert.deepEqual(usableAfter.points[2].source.packet.body.readings, [30, 15, 35]);
});

test('storage gaps, missing volumes and CRC-damaged frames are distinct and replayable', t => {
  const job = workstation(t);
  const folder = join(job.folder, 'categories');
  mkdirSync(join(folder, 'v'), { recursive: true });
  writeFileSync(join(folder, 'cal.json'), JSON.stringify(calibration()));

  // One complete window stream, reused by the three fixtures.
  const stream = buildCategoryStream();
  const calPath = join(folder, 'cal.json');

  // 1) A real storage hole interrupts the open window between dark and light.
  writeFileSync(join(folder, 'v', 'gap-a.bin'), stream.subarray(0, 140));
  writeFileSync(join(folder, 'v', 'gap-b.bin'), stream.subarray(152));
  const gapManifest = writeManifest(folder, [
    { id: 'gap-a', path: 'v/gap-a.bin', logicalStart: 0, length: 140 },
    { id: 'gap-b', path: 'v/gap-b.bin', logicalStart: 152, length: stream.length - 152 }
  ], 'gap-manifest.json');
  const gapCase = join(folder, 'gap.case');
  const gapSummary = scan({ casePath: gapCase, manifestPath: gapManifest, calibrationPath: calPath });
  assert.equal(gapSummary.complete, true);
  const gapEntry = lastCheckpoint(gapCase);
  const gapReport = report(gapEntry);
  assert.deepEqual(gapReport.cycles.map(cycle => [cycle.key, cycle.status, cycle.reason]), [
    ['7:60', 'interrupted', 'storage-gap']
  ]);
  assert.equal(gapReport.telemetry.storageGapBytes, 12);
  assert.equal(gapReport.telemetry.breakCounts['storage-gap'], 1);
  assert.equal(audit(gapEntry, 140, 10).events[0].type, 'storage-gap');
  assert.equal(verify({ casePath: gapCase, manifestPath: gapManifest, calibrationPath: calPath }).verified, true);

  // 2) A declared volume file that is absent is a missing-volume break.
  const missingManifest = writeManifest(folder, [
    { id: 'present-a', path: 'v/gap-a.bin', logicalStart: 0, length: 104 },
    { id: 'ghost', path: 'v/ghost.bin', logicalStart: 104, length: stream.length - 104 }
  ], 'missing-manifest.json');
  const missingCase = join(folder, 'missing.case');
  scan({ casePath: missingCase, manifestPath: missingManifest, calibrationPath: calPath });
  const missingReport = report(lastCheckpoint(missingCase));
  assert.deepEqual(missingReport.cycles.map(cycle => [cycle.key, cycle.status, cycle.reason]), [
    ['7:60', 'interrupted', 'missing-volume']
  ]);
  assert.equal(missingReport.telemetry.missingVolumeBytes, stream.length - 104);
  const ghostEntry = missingReport.volumes.entries.find(volume => volume.id === 'ghost');
  assert.equal(ghostEntry.present, false);
  assert.equal(ghostEntry.sha256, null);
  const missingEvent = audit(lastCheckpoint(missingCase), 104, 5).events[0];
  assert.equal(missingEvent.type, 'missing-volume');
  assert.deepEqual(missingEvent.volumeIds, ['ghost']);
  assert.equal(verify({ casePath: missingCase, manifestPath: missingManifest, calibrationPath: calPath }).verified, true);

  // 3) Present bytes with a bad CRC stay a frame-corruption discarded span.
  const damaged = Buffer.from(stream);
  damaged[139] ^= 1; // last byte of the dark ADC frame CRC (dark ends at 140)
  writeFileSync(join(folder, 'v', 'damaged.bin'), damaged);
  const damagedManifest = writeManifest(folder, [
    { id: 'damaged', path: 'v/damaged.bin', logicalStart: 0, length: damaged.length }
  ], 'damaged-manifest.json');
  const damagedCase = join(folder, 'damaged.case');
  scan({ casePath: damagedCase, manifestPath: damagedManifest, calibrationPath: calPath });
  const damagedEntry = lastCheckpoint(damagedCase);
  const damagedReport = report(damagedEntry);
  assert.deepEqual(damagedReport.cycles.map(cycle => [cycle.key, cycle.status, cycle.reason]), [
    ['7:60', 'interrupted', 'discarded-bytes']
  ]);
  const discarded = audit(damagedEntry, 104, 10).events.find(event => event.type === 'discarded-bytes');
  assert.ok(discarded);
  assert.deepEqual(discarded.candidates, { checksum: 1 });
  assert.equal(discarded.end - discarded.offset, 36);
  assert.equal(verify({ casePath: damagedCase, manifestPath: damagedManifest, calibrationPath: calPath }).verified, true);
});

test('a frame split exactly at an abutting volume seam is reassembled and sealed across volumes', t => {
  const job = workstation(t);
  const folder = join(job.folder, 'seam');
  mkdirSync(join(folder, 'v'), { recursive: true });
  writeFileSync(join(folder, 'cal.json'), JSON.stringify(calibration()));
  const stream = buildCategoryStream(); // dark ADC frame spans [104,140)
  const cut = 130; // inside the dark ADC readings payload
  writeFileSync(join(folder, 'v', 'seam-a.bin'), stream.subarray(0, cut));
  writeFileSync(join(folder, 'v', 'seam-b.bin'), stream.subarray(cut));
  const manifestPath = writeManifest(folder, [
    { id: 'seam-a', path: 'v/seam-a.bin', logicalStart: 0, length: cut },
    { id: 'seam-b', path: 'v/seam-b.bin', logicalStart: cut, length: stream.length - cut }
  ], 'seam-manifest.json');
  const casePath = join(folder, 'seam.case');
  const summary = scan({ casePath, manifestPath, calibrationPath: join(folder, 'cal.json') });
  assert.equal(summary.complete, true);
  assert.equal(summary.events, 7); // seven frames, no break records
  const entry = lastCheckpoint(casePath);
  const r = report(entry);
  assert.deepEqual(r.cycles.map(cycle => [cycle.key, cycle.status, cycle.reason]), [
    ['7:60', 'usable', 'sealed']
  ]);
  assert.deepEqual(r.cycles[0].value, { dissolvedProxy: 20, scatteringProxy: 5 });
  assert.equal(r.volumes.overlaps.length, 0);
  assert.equal(r.volumes.conflicts.length, 0);

  // The seam-spanning dark point has disjoint physical traces on both volumes.
  const witnessed = witnessVolumeCycle(entry, manifestPath, '7:60');
  const dark = witnessed.points[1];
  assert.equal(witnessed.points[1].role, 'dark');
  assert.deepEqual(dark.source.packet.body.readings, [10, 10, 10]);
  assert.deepEqual(dark.source.volumeTraces.map(trace => [trace.volumeId, trace.physicalOffset, trace.physicalEnd]), [
    ['seam-a', 104, 130],
    ['seam-b', 0, 10]
  ]);
  const traceA = dark.source.volumeTraces[0];
  const traceB = dark.source.volumeTraces[1];
  assert.equal(traceA.hex, readFileSync(join(folder, 'v', 'seam-a.bin')).subarray(104, 130).toString('hex'));
  assert.equal(traceB.hex, readFileSync(join(folder, 'v', 'seam-b.bin')).subarray(0, 10).toString('hex'));
  assert.equal(verify({ casePath, manifestPath, calibrationPath: join(folder, 'cal.json') }).verified, true);
});

test('manifest validation rejects malformed and inconsistent volume declarations', t => {
  const job = workstation(t);
  const folder = join(job.folder, 'invalid');
  mkdirSync(folder, { recursive: true });
  const good = join(folder, 'v.bin');
  writeFileSync(good, Buffer.alloc(16, 7));
  const raw = value => Buffer.from(JSON.stringify(value));
  assert.throws(() => parseVolumeManifest(raw({ schema: 2, volumes: [] }), join(folder, 'm.json')), /schema 1/);
  assert.throws(() => parseVolumeManifest(raw({ schema: 1, volumes: [] }), join(folder, 'm.json')), /1 to 64/);
  assert.throws(() => parseVolumeManifest(raw({
    schema: 1,
    volumes: [
      { id: 'x', path: good, logicalStart: 0, length: 16 },
      { id: 'x', path: good, logicalStart: 16, length: 16 }
    ]
  }), join(folder, 'm.json')), /duplicate volume id/);
  assert.throws(() => parseVolumeManifest(raw({
    schema: 1,
    volumes: [{ id: 'x', path: good, logicalStart: 0, physicalStart: 10, length: 16 }]
  }), join(folder, 'm.json')), /exceeds the file size/);
  assert.throws(() => parseVolumeManifest(raw({
    schema: 1,
    volumes: [{ id: 'x', path: join(folder, 'missing.bin'), logicalStart: 0 }]
  }), join(folder, 'm.json')), /no stored length/);
  assert.throws(() => parseVolumeManifest(Buffer.from('not json'), join(folder, 'm.json')), /UTF-8 JSON/);
  // The CLI surfaces manifest errors as a failed command, not a stack trace.
  const bad = writeManifest(folder, [{ id: 'x', path: 'v.bin', logicalStart: 0, length: 99 }], 'bad.json');
  const result = cli('scan', '--manifest', bad, '--calibration', job.calibrationPath, '--case', join(folder, 'c.case'));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^station-trace:/);
});

test('replacing an incorporated volume is detected by resume, verify and witness while old generations keep conclusions', t => {
  const job = workstation(t);
  const casePath = join(job.folder, 'replace.case');
  const manifestArgs = ['--manifest', job.manifestPath, '--calibration', job.calibrationPath, '--case', casePath];
  const first = run('scan', ...manifestArgs, '--limit', '4');
  const gen1Entry = lastCheckpoint(casePath, 1);
  const gen1Hash = gen1Entry.hash;
  assert.equal(first.generation, 1);

  // Replace vol-b with same-length different bytes.
  const originalB = readFileSync(job.volumePaths['vol-b']);
  const replaced = Buffer.from(originalB);
  replaced[20] ^= 0xff;
  writeFileSync(job.volumePaths['vol-b'], replaced);

  assert.throws(() => scan({
    casePath, manifestPath: job.manifestPath, calibrationPath: job.calibrationPath
  }), /immutable case inputs/);
  assert.throws(() => verify({
    casePath, manifestPath: job.manifestPath, calibrationPath: job.calibrationPath
  }), /immutable case inputs/);
  assert.throws(() => witnessVolumeCycle(lastCheckpoint(casePath), job.manifestPath, '7:41'),
    /immutable case inputs/);
  const cliScan = cli('scan', ...manifestArgs);
  assert.equal(cliScan.status, 1);
  assert.match(cliScan.stderr, /immutable case inputs/);
  const cliVerify = cli('verify', ...manifestArgs);
  assert.equal(cliVerify.status, 1);

  // No new generation was committed and generation 1 still shows its conclusion.
  assert.deepEqual([...history(casePath)].map(entry => entry.body.generation), [1]);
  assert.equal(lastCheckpoint(casePath, 1).hash, gen1Hash);
  const oldReport = report(lastCheckpoint(casePath, 1));
  assert.deepEqual(oldReport.openWindow, {
    key: '7:41', beginOffset: 68, passesObserved: 1, passesExpected: 3
  });
  assert.equal(oldReport.volumes.conflicts.length, 0);

  // Restoring the exact bytes makes the case continuable and reproducible.
  writeFileSync(job.volumePaths['vol-b'], originalB);
  const resumed = run('scan', ...manifestArgs);
  assert.equal(resumed.generation, 2);
  assert.equal(resumed.complete, true);
  assert.equal(run('verify', ...manifestArgs).checkpoint, resumed.checkpoint);
});

test('single-file cases and original offset references keep working unchanged', t => {
  const job = workstation(t);
  const legacyCase = join(job.folder, 'legacy.case');
  const result = scan({
    casePath: legacyCase,
    capturePath: job.referencePath,
    calibrationPath: job.calibrationPath
  });
  assert.equal(result.input, 'capture');
  const entry = lastCheckpoint(legacyCase);
  const r = report(entry);
  assert.equal(r.volumes, undefined);
  assert.deepEqual(r.cycles.map(c => c.key), ['7:41', '7:42', '7:43']);
  // Original offset references resolve through audit and witness --capture.
  const page = audit(entry, 68, 1);
  assert.equal(page.events[0].offset, 68);
  const witnessed = witnessCycle(entry, job.referencePath, '7:41');
  assert.equal(witnessed.points[0].source.packet.name, 'BEGIN');
  const cliWitness = run('witness', '--case', legacyCase, '--capture', job.referencePath, '--cycle', '7:41');
  assert.equal(cliWitness.checkpoint, entry.hash);
  // Mixing input modes for an existing case is rejected.
  assert.throws(() => scan({
    casePath: legacyCase, manifestPath: job.manifestPath, calibrationPath: job.calibrationPath
  }), /immutable case inputs/);
});

test('compare reports volume ledger growth across the handover generations', t => {
  const job = workstation(t);
  run('scan', ...volumeArgs(job), '--limit', '4');
  run('scan', ...volumeArgs(job));
  const delta = compare(job.casePath, 1, 2);
  assert.equal(delta.coverage.fromOffset, 140);
  assert.equal(delta.coverage.toOffset, job.layout.total);
  assert.equal(delta.volume.overlaps.before, 1);
  assert.equal(delta.volume.overlaps.after, 1);
  assert.equal(delta.volume.conflicts.before, 0);
  assert.equal(delta.volume.conflicts.after, 1);
  assert.equal(delta.volume.conflicts.added[0].offset, job.layout.conflictRange.offset);
  assert.equal(delta.resolvedCycles[0].key, '7:41');
  assert.equal(delta.resolvedCycles[0].previouslyOpen, true);
  assert.equal(delta.resolvedCycles[0].status, 'usable');
  assert.equal(delta.windowAfter, null);
});

test('CLI rejects ambiguous or missing input selectors', t => {
  const job = workstation(t);
  const both = cli('scan', '--case', job.casePath, '--calibration', job.calibrationPath,
    '--capture', job.referencePath, '--manifest', job.manifestPath);
  assert.equal(both.status, 1);
  assert.match(both.stderr, /exactly one of --capture or --manifest/);
  const neither = cli('scan', '--case', job.casePath, '--calibration', job.calibrationPath);
  assert.equal(neither.status, 1);
  assert.match(neither.stderr, /exactly one|requires --capture/);
  const witnessNeither = cli('witness', '--case', job.casePath, '--cycle', '7:41');
  assert.equal(witnessNeither.status, 1);
  assert.match(witnessNeither.stderr, /exactly one of --capture or --manifest/);
});
