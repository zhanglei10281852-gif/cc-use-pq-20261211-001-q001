import { MAX_CAPTURE_BYTES, readCapture, sha256 } from '../wire/frame.mjs';
import { loadCalibration, MAX_CALIBRATION_BYTES } from '../optics/calibration.mjs';
import { applyEvent, emptyRecorder, finishCapture, MAX_EVENTS } from '../trace/recorder.mjs';
import { commitCheckpoint, history, lastCheckpoint, readRegular, requireMatchingInputs } from './checkpoints.mjs';
import { scanLogical } from '../wire/logical.mjs';
import { openVolumeInputs, syncVolumeState } from './volumes.mjs';

function openCaptureInputs(capturePath, calibrationPath) {
  const bytes = readRegular(capturePath, MAX_CAPTURE_BYTES);
  const calibration = readRegular(calibrationPath, MAX_CALIBRATION_BYTES);
  return {
    kind: 'capture',
    bytes,
    catalog: loadCalibration(calibration),
    identity: {
      capture: { length: bytes.length, sha256: sha256(bytes) },
      calibrationSha256: sha256(calibration)
    }
  };
}

function resolveManifestPath(options) {
  return options.manifestPath ?? options.manifest ?? options.volumes ?? options.volumeManifest ?? null;
}

function openInputs(options) {
  const manifestPath = resolveManifestPath(options);
  if (manifestPath) {
    return openVolumeInputs({ manifestPath, calibrationPath: options.calibrationPath });
  }
  if (!options.capturePath) {
    throw new Error('scan requires --capture or --manifest');
  }
  return openCaptureInputs(options.capturePath, options.calibrationPath);
}

function checkpointSummary(entry) {
  const summary = {
    generation: entry.body.generation,
    checkpoint: entry.hash,
    bytesExamined: entry.body.state.cursor,
    events: entry.body.state.events.length,
    complete: entry.body.state.endOfCapture
  };
  if (entry.body.identity.kind === 'volumes') {
    const volume = entry.body.state.volume;
    summary.input = 'volumes';
    summary.volumes = {
      logicalLength: entry.body.identity.logicalLength,
      present: entry.body.identity.volumes.filter(volume => volume.present).length,
      total: entry.body.identity.volumes.length,
      overlaps: volume?.overlaps.length ?? 0,
      conflicts: volume?.conflicts.length ?? 0
    };
  } else {
    summary.input = 'capture';
  }
  return summary;
}

function runScanEvents(state, input, limit) {
  let count = 0;
  if (input.kind === 'volumes') {
    for (const event of scanLogical(input.plan, state.cursor)) {
      applyEvent(state, event, input.catalog);
      if (++count === limit) {
        break;
      }
    }
    syncVolumeState(state, input);
    if (state.cursor === input.plan.length) {
      finishCapture(state, input.plan.length);
    }
  } else {
    for (const event of readCapture(input.bytes, state.cursor)) {
      applyEvent(state, event, input.catalog);
      if (++count === limit) {
        break;
      }
    }
    if (state.cursor === input.bytes.length) {
      finishCapture(state, input.bytes.length);
    }
  }
}

export function scan(options) {
  const limit = options.limit ?? MAX_EVENTS;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS) {
    throw new Error('scan limit must be between 1 and ' + MAX_EVENTS);
  }
  const input = openInputs(options);
  const previous = lastCheckpoint(options.casePath);
  requireMatchingInputs(previous, input.identity);
  if (previous?.body.state.endOfCapture) {
    return checkpointSummary(previous);
  }
  const state = previous ? structuredClone(previous.body.state) : emptyRecorder();
  runScanEvents(state, input, limit);
  return checkpointSummary(commitCheckpoint(options.casePath, previous, input.identity, state));
}

function replayToCursor(reconstructed, iterator, savedCursor, catalog, generation) {
  while (reconstructed.cursor < savedCursor) {
    const next = iterator.next();
    if (next.done || next.value.end > savedCursor) {
      throw new Error('checkpoint cuts through an evidence event at generation ' + generation);
    }
    applyEvent(reconstructed, next.value, catalog);
  }
}

export function verify(options) {
  const input = openInputs(options);
  const bound = input.kind === 'volumes' ? input.plan.length : input.bytes.length;
  const reconstructed = emptyRecorder();
  const events = input.kind === 'volumes'
    ? scanLogical(input.plan)
    : readCapture(input.bytes);
  let last = null;
  for (const entry of history(options.casePath)) {
    requireMatchingInputs(entry, input.identity);
    const saved = entry.body.state;
    replayToCursor(reconstructed, events, saved.cursor, input.catalog, entry.body.generation);
    if (input.kind === 'volumes') {
      syncVolumeState(reconstructed, input);
    }
    if (reconstructed.cursor === bound) {
      finishCapture(reconstructed, bound);
    }
    if (JSON.stringify(reconstructed) !== JSON.stringify(saved)) {
      throw new Error('replay disagrees with saved state at generation ' + entry.body.generation);
    }
    last = entry;
  }
  if (!last) {
    throw new Error('case has no committed checkpoint');
  }
  return { verified: true, ...checkpointSummary(last) };
}
