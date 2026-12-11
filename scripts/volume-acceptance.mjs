import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { writeVolumeBench } from '../samples/volumes-bench.mjs';
import { buildCategoryStream } from '../samples/category-bench.mjs';
import { calibration } from '../samples/bench.mjs';

const cli = resolve('bin/station-trace.mjs');
const folder = mkdtempSync(join(tmpdir(), 'station-volume-acceptance-'));
let copyRoot = null;

function command(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function failing(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 1, 'expected failure for ' + args.join(' '));
  assert.match(result.stderr, /^station-trace:/);
  return result.stderr;
}

function manifestArgs(casePath, inputs) {
  return ['--manifest', inputs.manifestPath, '--calibration', inputs.calibrationPath, '--case', casePath];
}

try {
  const inputs = writeVolumeBench(folder);
  const handover = join(folder, 'handover.case');
  const whole = join(folder, 'whole.case');

  // Generation 1 stops inside the cross-volume window after the seam-spanning
  // dark ADC frame: the handover view must match the undisputed flow.
  const partial = command('scan', ...manifestArgs(handover, inputs), '--limit', '4');
  assert.equal(partial.generation, 1);
  assert.equal(partial.complete, false);
  assert.equal(partial.events, 4);
  assert.equal(partial.bytesExamined, 140);
  const openReport = command('report', '--case', handover);
  assert.deepEqual(openReport.openWindow, {
    key: '7:41', beginOffset: 68, passesObserved: 1, passesExpected: 3
  });
  assert.deepEqual(openReport.volumes.entries.map(volume => volume.id), ['vol-a', 'vol-b', 'vol-c']);
  assert.equal(openReport.volumes.overlaps.length, 1);
  assert.equal(openReport.volumes.conflicts.length, 0);
  console.log('Volume partial report: ' + JSON.stringify(openReport.openWindow));

  const partialWitness = command('witness', '--case', handover, '--manifest', inputs.manifestPath, '--cycle', '7:41');
  assert.deepEqual(partialWitness.points.map(point => point.role), ['begin', 'dark']);
  assert.deepEqual(partialWitness.points[1].source.volumeTraces.map(trace => trace.volumeId), ['vol-a', 'vol-b']);

  // Generation 2 reads the remaining volumes and closes the same acquisition.
  const finalScan = command('scan', ...manifestArgs(handover, inputs));
  assert.equal(finalScan.generation, 2);
  assert.equal(finalScan.complete, true);
  assert.equal(finalScan.events, 18);
  assert.equal(finalScan.volumes.overlaps, 1);
  assert.equal(finalScan.volumes.conflicts, 1);
  assert.deepEqual(command('scan', ...manifestArgs(handover, inputs)).checkpoint, finalScan.checkpoint);

  const finalReport = command('report', '--case', handover);
  assert.deepEqual(finalReport.cycles.map(cycle => [cycle.key, cycle.status, cycle.reason]), [
    ['7:41', 'usable', 'sealed'],
    ['7:42', 'interrupted', 'overlap-conflict'],
    ['7:43', 'usable', 'sealed']
  ]);
  assert.deepEqual(finalReport.cycles[0].value, { dissolvedProxy: 20, scatteringProxy: 5 });
  assert.deepEqual(finalReport.cycles[2].value, { dissolvedProxy: 20, scatteringProxy: 5 });
  const conflict = finalReport.volumes.conflicts[0];
  assert.deepEqual([conflict.offset, conflict.end], [312, 352]);
  assert.equal(conflict.sources.length, 2);
  assert.notEqual(conflict.sources[0].digest, conflict.sources[1].digest);
  const duplicate = finalReport.volumes.overlaps[0];
  assert.deepEqual([duplicate.offset, duplicate.end], [91, 131]);
  assert.deepEqual(duplicate.sources.map(source => source.volumeId), ['vol-a', 'vol-b']);

  // Historical generation retains the handover conclusion.
  assert.deepEqual(command('report', '--case', handover, '--generation', '1'), openReport);
  assert.equal(command('verify', ...manifestArgs(handover, inputs)).checkpoint, finalScan.checkpoint);

  // A clean full scan of the same ordered list yields the same report as the
  // segmented handover, and a fresh case agrees too.
  command('scan', ...manifestArgs(whole, inputs));
  assert.deepEqual(command('report', '--case', whole), finalReport);

  // Audit walks the logical axis exactly once, including break records.
  let offset = 0;
  const events = [];
  do {
    const page = command('audit', '--case', handover, '--offset', String(offset), '--limit', '3');
    events.push(...page.events);
    offset = page.continuation;
  } while (offset !== null);
  assert.equal(events[0].offset, 0);
  assert.equal(events.at(-1).end, inputs.layout.total);
  for (let i = 1; i < events.length; i++) {
    assert.equal(events[i - 1].end, events[i].offset);
  }
  assert.ok(events.find(event => event.type === 'overlap-conflict'));
  assert.equal(command('audit', '--case', handover, '--offset', '312', '--limit', '1').events[0].type,
    'overlap-conflict');

  // Witness binds the cross-seam reading to both physical volumes and shows the
  // conflicted window's closure as an unresolved two-source span.
  const forensic = command('witness', '--case', handover, '--manifest', inputs.manifestPath, '--cycle', '7:41');
  assert.deepEqual(forensic.points.map(point => point.role), ['begin', 'dark', 'light-1', 'light-2', 'closure']);
  assert.deepEqual(forensic.points[1].source.volumeTraces.map(trace => trace.volumeId), ['vol-a', 'vol-b']);
  assert.equal(forensic.anchorSources[0].offset, 32);
  const conflicted = command('witness', '--case', handover, '--manifest', inputs.manifestPath, '--cycle', '7:42');
  assert.equal(conflicted.status, 'interrupted');
  assert.equal(conflicted.points.at(-1).source.type, 'overlap-conflict');
  const after = command('explain', '--case', handover, '--cycle', '7:43');
  assert.equal(after.summary.status, 'usable');
  assert.deepEqual(after.summary.flags, []);

  const delta = command('compare', '--case', handover, '--from', '1', '--to', '2');
  assert.equal(delta.coverage.fromOffset, 140);
  assert.equal(delta.coverage.toOffset, 608);
  assert.equal(delta.resolvedCycles[0].key, '7:41');
  assert.equal(delta.resolvedCycles[0].previouslyOpen, true);
  assert.equal(delta.resolvedCycles[0].status, 'usable');
  assert.equal(delta.windowBefore.key, '7:41');
  assert.equal(delta.windowAfter, null);
  assert.equal(delta.volume.conflicts.added.length, 1);
  console.log('Volume generation delta: ' + JSON.stringify({
    coverage: delta.coverage, windowBefore: delta.windowBefore, volume: delta.volume
  }));

  // Replacing any incorporated volume in a copied case must fail continuation,
  // verification and witness, while generation 1 stays readable.
  copyRoot = mkdtempSync(join(tmpdir(), 'station-volume-replace-'));
  const copy = join(copyRoot, 'acquisition');
  cpSync(folder, copy, { recursive: true });
  const copiedInputs = {
    manifestPath: join(copy, 'manifest.json'),
    calibrationPath: join(copy, 'bench-calibration.json')
  };
  const copiedCase = join(copy, 'handover.case');
  const mutated = join(copy, 'volumes', 'vol-c.bin');
  const bytes = readFileSync(mutated);
  bytes[100] ^= 0xff;
  writeFileSync(mutated, bytes);
  assert.match(failing('scan', ...manifestArgs(copiedCase, copiedInputs)), /immutable case inputs/);
  assert.match(failing('verify', ...manifestArgs(copiedCase, copiedInputs)), /immutable case inputs/);
  assert.match(failing('witness', '--case', copiedCase, '--manifest', copiedInputs.manifestPath, '--cycle', '7:41'),
    /immutable case inputs/);
  const oldGeneration = command('report', '--case', copiedCase, '--generation', '1');
  assert.deepEqual(oldGeneration.openWindow, {
    key: '7:41', beginOffset: 68, passesObserved: 1, passesExpected: 3
  });
  assert.equal(oldGeneration.volumes.conflicts.length, 0);
  console.log('Replacement detection and historical generation OK');

  // The three byte-absence/corruption classes are distinct through the CLI.
  const categoryFolder = join(folder, 'categories');
  mkdirSync(join(categoryFolder, 'v'), { recursive: true });
  writeFileSync(join(categoryFolder, 'cal.json'), JSON.stringify(calibration()) + '\n');
  const stream = buildCategoryStream();
  writeFileSync(join(categoryFolder, 'v', 'gap-a.bin'), stream.subarray(0, 140));
  writeFileSync(join(categoryFolder, 'v', 'gap-b.bin'), stream.subarray(152));
  const gapManifest = join(categoryFolder, 'gap.json');
  writeFileSync(gapManifest, JSON.stringify({
    schema: 1,
    volumes: [
      { id: 'gap-a', path: 'v/gap-a.bin', logicalStart: 0, length: 140 },
      { id: 'gap-b', path: 'v/gap-b.bin', logicalStart: 152, length: stream.length - 152 }
    ]
  }) + '\n');
  const gapCase = join(categoryFolder, 'gap.case');
  command('scan', '--manifest', gapManifest, '--calibration', join(categoryFolder, 'cal.json'), '--case', gapCase);
  const gapReport = command('report', '--case', gapCase);
  assert.deepEqual(gapReport.cycles.map(cycle => [cycle.key, cycle.reason]), [['7:60', 'storage-gap']]);
  assert.equal(gapReport.telemetry.storageGapBytes, 12);

  const missingManifest = join(categoryFolder, 'missing.json');
  writeFileSync(missingManifest, JSON.stringify({
    schema: 1,
    volumes: [
      { id: 'present-a', path: 'v/gap-a.bin', logicalStart: 0, length: 104 },
      { id: 'ghost', path: 'v/ghost.bin', logicalStart: 104, length: stream.length - 104 }
    ]
  }) + '\n');
  const missingCase = join(categoryFolder, 'missing.case');
  command('scan', '--manifest', missingManifest, '--calibration', join(categoryFolder, 'cal.json'), '--case', missingCase);
  const missingReport = command('report', '--case', missingCase);
  assert.deepEqual(missingReport.cycles.map(cycle => [cycle.key, cycle.reason]), [['7:60', 'missing-volume']]);
  assert.equal(missingReport.volumes.entries.find(volume => volume.id === 'ghost').present, false);

  const damaged = Buffer.from(stream);
  damaged[139] ^= 1;
  writeFileSync(join(categoryFolder, 'v', 'damaged.bin'), damaged);
  const damagedManifest = join(categoryFolder, 'damaged.json');
  writeFileSync(damagedManifest, JSON.stringify({
    schema: 1,
    volumes: [{ id: 'damaged', path: 'v/damaged.bin', logicalStart: 0, length: damaged.length }]
  }) + '\n');
  const damagedCase = join(categoryFolder, 'damaged.case');
  command('scan', '--manifest', damagedManifest, '--calibration', join(categoryFolder, 'cal.json'), '--case', damagedCase);
  const damagedReport = command('report', '--case', damagedCase);
  assert.deepEqual(damagedReport.cycles.map(cycle => [cycle.key, cycle.reason]), [['7:60', 'discarded-bytes']]);
  const damagedAudit = command('audit', '--case', damagedCase, '--offset', '104', '--limit', '10');
  assert.deepEqual(damagedAudit.events.find(event => event.type === 'discarded-bytes').candidates, { checksum: 1 });
  console.log('Volume category acceptance OK: storage-gap, missing-volume, checksum damage');
  console.log('Volume acceptance passed');
} finally {
  rmSync(folder, { recursive: true, force: true });
  if (copyRoot) {
    rmSync(copyRoot, { recursive: true, force: true });
  }
}
