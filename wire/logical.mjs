import { MAX_CAPTURE_BYTES, readCapture, sha256 } from './frame.mjs';

export const MAX_VOLUMES = 64;
export const MAX_MANIFEST_BYTES = 256 * 1024;

// Non-packet logical event kinds. Their type is also the recorder closure reason.
export const EVENT_STORAGE_GAP = 'storage-gap';
export const EVENT_MISSING_VOLUME = 'missing-volume';
export const EVENT_OVERLAP_CONFLICT = 'overlap-conflict';
export const BREAK_EVENT_TYPES = new Set([
  'discarded-bytes',
  EVENT_STORAGE_GAP,
  EVENT_MISSING_VOLUME,
  EVENT_OVERLAP_CONFLICT
]);

/**
 * A volume entry describes one file of the ordered acquisition:
 *   logicalStart            logical coordinate of the first stored byte
 *   physicalStart           first byte inside the volume file that is stored
 *   length                  number of stored bytes (the 实存范围 length)
 *   bytes                   full volume file Buffer, or null when the file is absent
 * The mapped logical interval is [logicalStart, logicalStart + length).
 * Physical coordinates reported in provenance are file-relative.
 */
function validateEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('volume manifest requires at least one volume');
  }
  if (entries.length > MAX_VOLUMES) {
    throw new Error('volume manifest exceeds the ' + MAX_VOLUMES + ' volume limit');
  }
  let logicalLength = 0;
  let previousStart = -1;
  for (const [index, entry] of entries.entries()) {
    const where = 'volumes[' + index + ']';
    if (!entry || typeof entry.id !== 'string' || entry.id === '') {
      throw new Error(where + '.id is required');
    }
    if (!Number.isSafeInteger(entry.logicalStart) || entry.logicalStart < 0) {
      throw new Error(where + '.logicalStart must be an unsigned safe integer');
    }
    if (!Number.isSafeInteger(entry.physicalStart) || entry.physicalStart < 0) {
      throw new Error(where + '.physicalStart must be an unsigned safe integer');
    }
    if (!Number.isSafeInteger(entry.length) || entry.length < 1 || entry.length > MAX_CAPTURE_BYTES) {
      throw new Error(where + '.length must be between 1 and ' + MAX_CAPTURE_BYTES);
    }
    if (entry.bytes !== null && entry.bytes !== undefined) {
      if (!Buffer.isBuffer(entry.bytes)) {
        throw new Error(where + ' has unreadable volume bytes');
      }
      if (entry.physicalStart + entry.length > entry.bytes.length) {
        throw new Error(where + ' declared physical range exceeds the stored file');
      }
    }
    const end = entry.logicalStart + entry.length;
    if (end > MAX_CAPTURE_BYTES) {
      throw new Error(where + ' logical span exceeds the ' + MAX_CAPTURE_BYTES + ' capture limit');
    }
    if (entry.logicalStart < previousStart) {
      throw new Error('volume ' + entry.id + ' logicalStart precedes the previous ordered volume');
    }
    previousStart = entry.logicalStart;
    logicalLength = Math.max(logicalLength, end);
  }
  return logicalLength;
}

function sourceKey(refs) {
  return refs.map(ref => ref.volumeId).sort().join('|');
}

function mergeGroups(segments, match) {
  const groups = [];
  for (const segment of segments) {
    if (!match(segment)) {
      continue;
    }
    const key = sourceKey(segment.status === 'ok' ? segment.refs : segment.sources);
    const last = groups.at(-1);
    if (last && last.key === key && last.end === segment.start) {
      last.end = segment.end;
      last.segments.push(segment);
    } else {
      groups.push({ key, start: segment.start, end: segment.end, segments: [segment] });
    }
  }
  return groups;
}

/**
 * Intersect every present volume with the logical half-open range and return one
 * file-relative physical reference per volume.
 */
export function refsForRange(entries, start, end) {
  const refs = [];
  for (const entry of entries) {
    if (!entry.bytes) {
      continue;
    }
    const lo = Math.max(start, entry.logicalStart);
    const hi = Math.min(end, entry.logicalStart + entry.length);
    if (lo >= hi) {
      continue;
    }
    refs.push({
      volumeId: entry.id,
      offset: entry.physicalStart + (lo - entry.logicalStart),
      end: entry.physicalStart + (hi - entry.logicalStart)
    });
  }
  return refs;
}

function ledgerOverlap(group, entries) {
  const bytes = Buffer.concat(group.segments.map(segment => segment.bytes));
  return {
    offset: group.start,
    end: group.end,
    digest: sha256(bytes),
    sources: refsForRange(entries, group.start, group.end)
  };
}

function ledgerConflict(group, entries) {
  const sources = [];
  for (const entry of entries) {
    if (!entry.bytes) {
      continue;
    }
    const lo = Math.max(group.start, entry.logicalStart);
    const hi = Math.min(group.end, entry.logicalStart + entry.length);
    if (lo >= hi) {
      continue;
    }
    const physicalOffset = entry.physicalStart + (lo - entry.logicalStart);
    const slice = entry.bytes.subarray(physicalOffset, entry.physicalStart + (hi - entry.logicalStart));
    sources.push({
      volumeId: entry.id,
      offset: physicalOffset,
      end: entry.physicalStart + (hi - entry.logicalStart),
      digest: sha256(slice)
    });
  }
  return { offset: group.start, end: group.end, sources };
}

/**
 * Build the atomic logical coverage plan for an ordered volume list.
 *
 * Segment statuses:
 *   ok       bytes are determined (one source, or several byte-identical sources)
 *   conflict several present volumes disagree on the bytes
 *   gap      no present volume covers the range; cause distinguishes a declared
 *            but absent volume (missing-volume) from a plain storage hole
 */
export function buildLogicalPlan(entries) {
  const logicalLength = validateEntries(entries);
  const cuts = new Set([0, logicalLength]);
  for (const entry of entries) {
    cuts.add(entry.logicalStart);
    cuts.add(entry.logicalStart + entry.length);
  }
  const boundaries = [...cuts].sort((a, b) => a - b);
  const segments = [];
  for (let i = 0; i + 1 < boundaries.length; i++) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    if (end <= start) {
      continue;
    }
    const covering = entries.filter(entry =>
      entry.logicalStart <= start && end <= entry.logicalStart + entry.length);
    const present = covering.filter(entry => entry.bytes);
    const missing = covering.filter(entry => !entry.bytes);
    const segment = { start, end };
    if (present.length > 0) {
      const slices = present.map(entry => entry.bytes.subarray(
        entry.physicalStart + (start - entry.logicalStart),
        entry.physicalStart + (end - entry.logicalStart)));
      const identical = slices.every(slice => slice.equals(slices[0]));
      if (identical) {
        segment.status = 'ok';
        segment.bytes = slices[0];
        segment.refs = present.map((entry, index) => ({
          volumeId: entry.id,
          offset: entry.physicalStart + (start - entry.logicalStart),
          end: entry.physicalStart + (end - entry.logicalStart),
          digest: sha256(slices[index])
        }));
      } else {
        segment.status = 'conflict';
        segment.sources = present.map((entry, index) => ({
          volumeId: entry.id,
          offset: entry.physicalStart + (start - entry.logicalStart),
          end: entry.physicalStart + (end - entry.logicalStart),
          digest: sha256(slices[index])
        }));
      }
    } else if (missing.length > 0) {
      segment.status = 'gap';
      segment.cause = EVENT_MISSING_VOLUME;
      segment.volumeIds = missing.map(entry => entry.id);
    } else {
      segment.status = 'gap';
      segment.cause = EVENT_STORAGE_GAP;
      segment.volumeIds = [];
    }
    segments.push(segment);
  }

  // Maximal runs of determined bytes; adjacent ok segments (including seams
  // between different volumes and identical overlaps) assemble one stream.
  const runs = [];
  for (const segment of segments) {
    if (segment.status !== 'ok') {
      continue;
    }
    const last = runs.at(-1);
    if (last && last.end === segment.start) {
      last.end = segment.end;
      last.parts.push(segment);
    } else {
      runs.push({ start: segment.start, end: segment.end, parts: [segment] });
    }
  }
  for (const run of runs) {
    run.bytes = Buffer.concat(run.parts.map(part => part.bytes));
  }

  const overlapGroups = mergeGroups(segments, segment =>
    segment.status === 'ok' && segment.refs.length >= 2);
  const conflictGroups = mergeGroups(segments, segment => segment.status === 'conflict');
  const overlaps = overlapGroups.map(group => ledgerOverlap(group, entries));
  const conflicts = conflictGroups.map(group => ledgerConflict(group, entries));

  return { length: logicalLength, entries, segments, runs, overlaps, conflicts };
}

/** Assemble the undisputed logical bytes of a half-open range (witness use). */
export function sliceLogical(plan, start, end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start ||
      end > plan.length) {
    throw new Error('logical slice is out of range');
  }
  const parts = [];
  for (const segment of plan.segments) {
    if (segment.end <= start || segment.start >= end) {
      continue;
    }
    if (segment.status !== 'ok') {
      throw new Error('logical range crosses missing or conflicting bytes at offset ' + segment.start);
    }
    const lo = Math.max(start, segment.start);
    const hi = Math.min(end, segment.end);
    parts.push(segment.bytes.subarray(lo - segment.start, hi - segment.start));
  }
  return Buffer.concat(parts);
}

/**
 * Scan the logical acquisition. The event partition is contiguous in logical
 * coordinates exactly like readCapture for a single file. Validated packets and
 * discarded-byte spans carry file-relative `sources` provenance; gap, missing
 * volume and conflict regions are first-class break events.
 */
export function* scanLogical(plan, start = 0) {
  if (!Number.isSafeInteger(start) || start < 0 || start > plan.length) {
    throw new Error('logical cursor is out of range');
  }
  const pieces = [
    ...plan.runs.map(run => ({ kind: 'run', start: run.start, end: run.end, run })),
    ...plan.segments
      .filter(segment => segment.status !== 'ok')
      .map(segment => ({ kind: 'break', start: segment.start, end: segment.end, segment }))
  ].sort((a, b) => a.start - b.start || a.end - b.end);

  for (const piece of pieces) {
    if (piece.end <= start) {
      continue;
    }
    if (piece.kind === 'break') {
      const offset = Math.max(piece.start, start);
      const segment = piece.segment;
      if (segment.status === 'conflict') {
        yield {
          type: EVENT_OVERLAP_CONFLICT,
          offset,
          end: piece.end,
          sources: segment.sources
        };
      } else if (segment.cause === EVENT_MISSING_VOLUME) {
        yield {
          type: EVENT_MISSING_VOLUME,
          offset,
          end: piece.end,
          volumeId: segment.volumeIds[0] ?? null,
          volumeIds: [...segment.volumeIds]
        };
      } else {
        yield {
          type: EVENT_STORAGE_GAP,
          offset,
          end: piece.end,
          sources: []
        };
      }
      continue;
    }

    const run = piece.run;
    const localStart = Math.min(run.bytes.length, Math.max(0, start - run.start));
    for (const event of readCapture(run.bytes, localStart)) {
      const offset = run.start + event.offset;
      const end = run.start + event.end;
      yield {
        ...event,
        offset,
        end,
        sources: refsForRange(plan.entries, offset, end)
      };
    }
  }
}
