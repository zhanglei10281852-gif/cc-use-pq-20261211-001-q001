import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

import { loadCalibration, MAX_CALIBRATION_BYTES } from '../optics/calibration.mjs';
import { MAX_CAPTURE_BYTES, sha256 } from '../wire/frame.mjs';
import { buildLogicalPlan, MAX_MANIFEST_BYTES, MAX_VOLUMES } from '../wire/logical.mjs';
import { readRegular } from './checkpoints.mjs';

function manifestError(where, message) {
  return new Error('volume manifest ' + where + ': ' + message);
}

function objectValue(value, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw manifestError(where, 'must be a JSON object');
  }
}

function textValue(value, where) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 512) {
    throw manifestError(where, 'must be a non-empty string');
  }
  return value;
}

function uintValue(value, where, max) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw manifestError(where, 'must be an unsigned safe integer in [0, ' + max + ']');
  }
  return value;
}

function pick(record, names) {
  for (const name of names) {
    if (record[name] !== undefined && record[name] !== null) {
      return record[name];
    }
  }
  return undefined;
}

/**
 * Parse and validate the ordered volume manifest.
 *
 * Canonical entry:
 *   { "id": "vol-a", "path": "volumes/a.bin",
 *     "logicalStart": 0, "physicalStart": 0, "length": 4096 }
 * `physicalStart` defaults to 0; `length` defaults to the remaining file size
 * for a present volume and is required for a volume whose file is absent.
 * A few descriptive aliases are accepted for the same fields.
 */
export function parseVolumeManifest(rawBytes, manifestPath) {
  if (!Buffer.isBuffer(rawBytes) || rawBytes.length === 0 || rawBytes.length > MAX_MANIFEST_BYTES) {
    throw new Error('volume manifest must be a non-empty file within ' + MAX_MANIFEST_BYTES + ' bytes');
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes));
  } catch {
    throw new Error('volume manifest must be valid UTF-8 JSON');
  }
  if (Array.isArray(parsed)) {
    parsed = { schema: 1, volumes: parsed };
  }
  objectValue(parsed, 'root');
  for (const key of Object.keys(parsed)) {
    if (!['schema', 'volumes', 'volumeList', 'files', 'acquisition'].includes(key)) {
      throw manifestError('root', 'unknown field "' + key + '"');
    }
  }
  if (parsed.schema !== 1) {
    throw manifestError('schema', 'expected schema 1');
  }
  const volumeList = parsed.volumes ?? parsed.volumeList ?? parsed.files;
  if (!Array.isArray(volumeList) || volumeList.length < 1 || volumeList.length > MAX_VOLUMES) {
    throw manifestError('volumes', 'requires 1 to ' + MAX_VOLUMES + ' ordered volume entries');
  }

  const baseDirectory = dirname(resolve(manifestPath ?? 'volume-manifest.json'));
  const seenIds = new Set();
  const entries = volumeList.map((raw, index) => {
    const where = 'volumes[' + index + ']';
    objectValue(raw, where);
    const id = textValue(pick(raw, ['id', 'volumeId', 'label', 'name']), where + '.id');
    if (id.length > 128) {
      throw manifestError(where + '.id', 'is too long');
    }
    if (seenIds.has(id)) {
      throw manifestError(where + '.id', 'duplicate volume id "' + id + '"');
    }
    seenIds.add(id);

    const pathSpec = textValue(pick(raw, ['path', 'file', 'filename', 'volumePath', 'source']), where + '.path');
    const logicalStart = uintValue(
      pick(raw, ['logicalStart', 'logicalOffset', 'logicalBegin', 'offset', 'start']) ?? 0,
      where + '.logicalStart', MAX_CAPTURE_BYTES);

    let physicalStart = uintValue(
      pick(raw, ['physicalStart', 'physicalOffset', 'physicalBegin']) ?? 0,
      where + '.physicalStart', MAX_CAPTURE_BYTES);
    let length = pick(raw, ['length', 'storedLength', 'byteLength', 'size']);
    if (raw.physicalRange !== undefined) {
      const range = raw.physicalRange;
      if (Array.isArray(range) && range.length === 2) {
        physicalStart = uintValue(range[0], where + '.physicalRange[0]', MAX_CAPTURE_BYTES);
        length = uintValue(range[1] - range[0], where + '.physicalRange length', MAX_CAPTURE_BYTES);
      } else {
        objectValue(range, where + '.physicalRange');
        const rangeStart = range.offset ?? range.start ?? physicalStart;
        physicalStart = uintValue(rangeStart, where + '.physicalRange.offset', MAX_CAPTURE_BYTES);
        if (range.length !== undefined) {
          length = uintValue(range.length, where + '.physicalRange.length', MAX_CAPTURE_BYTES);
        } else if (range.end !== undefined) {
          length = uintValue(range.end - rangeStart, where + '.physicalRange', MAX_CAPTURE_BYTES);
        }
      }
    }
    if (length !== undefined) {
      length = uintValue(length, where + '.length', MAX_CAPTURE_BYTES);
    }

    const path = isAbsolute(pathSpec) ? pathSpec : resolve(baseDirectory, pathSpec);
    let bytes = null;
    let present = false;
    if (existsSync(path)) {
      bytes = readRegular(path, MAX_CAPTURE_BYTES);
      present = true;
      if (length === undefined) {
        length = bytes.length - physicalStart;
      }
      if (!Number.isSafeInteger(length) || length < 1) {
        throw manifestError(where + '.length', 'stored range must contain at least one byte');
      }
      if (physicalStart + length > bytes.length) {
        throw manifestError(where, 'physical range [' + physicalStart + ',' +
          (physicalStart + length) + ') exceeds the file size ' + bytes.length + ' for ' + id);
      }
    } else if (length === undefined) {
      throw manifestError(where, 'volume file is absent and no stored length is declared for ' + id);
    }

    return {
      id,
      pathSpec,
      path,
      logicalStart,
      physicalStart,
      length,
      bytes,
      present,
      sha256: present ? sha256(bytes.subarray(physicalStart, physicalStart + length)) : null
    };
  });

  const plan = buildLogicalPlan(entries);
  const identity = {
    kind: 'volumes',
    manifestSha256: sha256(rawBytes),
    logicalLength: plan.length,
    volumes: entries.map(entry => ({
      id: entry.id,
      logicalStart: entry.logicalStart,
      physicalStart: entry.physicalStart,
      length: entry.length,
      present: entry.present,
      sha256: entry.sha256
    }))
  };
  return {
    manifestPath: resolve(manifestPath ?? 'volume-manifest.json'),
    manifestBytes: rawBytes,
    manifest: parsed,
    entries,
    plan,
    identity
  };
}

export function loadVolumeManifest(manifestPath) {
  const raw = readRegular(manifestPath, MAX_MANIFEST_BYTES);
  return parseVolumeManifest(raw, manifestPath);
}

/** Open a manifest plus calibration exactly like the single-file input path. */
export function openVolumeInputs({ manifestPath, calibrationPath }) {
  const calibrationBytes = readRegular(calibrationPath, MAX_CALIBRATION_BYTES);
  const loaded = loadVolumeManifest(manifestPath);
  const catalog = loadCalibration(calibrationBytes);
  const identity = {
    ...loaded.identity,
    calibrationSha256: sha256(calibrationBytes)
  };
  return {
    kind: 'volumes',
    catalog,
    calibrationBytes,
    identity,
    manifestSha256: loaded.manifestSha256,
    logicalLength: loaded.logicalLength ?? loaded.plan.length,
    plan: loaded.plan,
    entries: loaded.entries
  };
}

/**
 * Snapshot the observed volume ledger into the recorder state. The ledger is a
 * deterministic function of the immutable plan and the committed cursor, so
 * full replay reconstructs it byte-for-byte.
 */
export function syncVolumeState(state, input) {
  const observed = record => record.end <= state.cursor;
  state.volume = {
    schema: 1,
    manifestSha256: input.manifestSha256,
    logicalLength: input.plan.length,
    entries: input.entries.map(entry => ({
      id: entry.id,
      path: entry.pathSpec,
      present: entry.present,
      sha256: entry.sha256,
      logicalRange: { offset: entry.logicalStart, end: entry.logicalStart + entry.length },
      physicalRange: { offset: entry.physicalStart, end: entry.physicalStart + entry.length }
    })),
    overlaps: input.plan.overlaps.filter(observed),
    conflicts: input.plan.conflicts.filter(observed)
  };
  return state.volume;
}

// Convenience aliases for programmatic callers and alternate module entry names.
export const loadManifest = loadVolumeManifest;
export const parseManifest = parseVolumeManifest;
export {
  buildLogicalPlan as buildVolumePlan,
  scanLogical as scanVolumeEvents,
  sliceLogical
} from '../wire/logical.mjs';
