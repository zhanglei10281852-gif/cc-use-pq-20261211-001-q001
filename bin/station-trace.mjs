#!/usr/bin/env node
import { parseArgs } from 'node:util';

import { scan, verify } from '../case/workflow.mjs';
import { lastCheckpoint } from '../case/checkpoints.mjs';
import { audit, explain, report } from '../case/views.mjs';
import { witnessCycle, witnessVolumeCycle } from '../case/witness.mjs';
import { compare } from '../case/compare.mjs';

const help = [
  'station-trace scan --calibration <file> --case <directory> (--capture <file> | --manifest <volume-manifest.json>) [--limit <events>]',
  'station-trace verify --calibration <file> --case <directory> (--capture <file> | --manifest <volume-manifest.json>)',
  'station-trace report --case <directory> [--generation <number>]',
  'station-trace explain --case <directory> --cycle <boot>:<cycle> [--generation <number>]',
  'station-trace witness --case <directory> --cycle <boot>:<cycle> (--capture <file> | --manifest <volume-manifest.json>) [--generation <number>]',
  'station-trace compare --case <directory> --from <generation> --to <generation>',
  'station-trace audit --case <directory> [--offset <bytes>] [--limit <events>] [--generation <number>]'
].join('\n');

const actions = {
  scan: { required: ['case', 'calibration'], optional: ['capture', 'manifest', 'volumes', 'volume-manifest', 'volume-list', 'limit'] },
  verify: { required: ['case', 'calibration'], optional: ['capture', 'manifest', 'volumes', 'volume-manifest', 'volume-list'] },
  report: { required: ['case'], optional: ['generation'] },
  explain: { required: ['case', 'cycle'], optional: ['generation'] },
  witness: { required: ['case', 'cycle'], optional: ['capture', 'manifest', 'volumes', 'volume-manifest', 'volume-list', 'generation'] },
  compare: { required: ['case', 'from', 'to'], optional: [] },
  audit: { required: ['case'], optional: ['offset', 'limit', 'generation'] }
};

function unsigned(value, option) {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('--' + option + ' must be an unsigned safe integer');
  }
  return Number(value);
}

function manifestPathFrom(values) {
  const candidates = [
    values.manifest,
    values.volumes,
    values['volume-manifest'] ?? values.volumeManifest,
    values['volume-list'] ?? values.volumeList
  ].filter(value => typeof value === 'string' && value !== '');
  if (candidates.length > 1) {
    throw new Error('only one volume manifest option may be supplied');
  }
  return candidates[0] ?? null;
}

function resolveInput(values, command) {
  const capturePath = values.capture ?? null;
  const manifestPath = manifestPathFrom(values);
  if (Boolean(capturePath) === Boolean(manifestPath)) {
    throw new Error(command + ' requires exactly one of --capture or --manifest');
  }
  return { capturePath, manifestPath };
}

function run(argv) {
  const [command, ...args] = argv;
  if (argv.length === 0 || (argv.length === 1 && command === '--help')) {
    process.stdout.write(help + '\n');
    return;
  }
  if (!Object.hasOwn(actions, command)) {
    throw new Error('unknown command ' + command + '. Use --help.');
  }
  const { required, optional } = actions[command];
  const options = Object.fromEntries([...required, ...optional].map(name => [name, { type: 'string' }]));
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  if (tokens.length !== Object.keys(values).length) {
    throw new Error('options may only be supplied once');
  }
  for (const field of required) {
    if (!values[field]) {
      throw new Error('missing --' + field);
    }
  }
  const casePath = values.case;
  const limit = values.limit === undefined ? undefined : unsigned(values.limit, 'limit');
  let output;
  if (command === 'scan' || command === 'verify') {
    const action = command === 'scan' ? scan : verify;
    const input = resolveInput(values, command);
    output = action({ casePath, calibrationPath: values.calibration, limit, ...input });
  } else if (command === 'compare') {
    output = compare(casePath, unsigned(values.from, 'from'), unsigned(values.to, 'to'));
  } else {
    const generation = values.generation === undefined ? undefined : unsigned(values.generation, 'generation');
    const entry = lastCheckpoint(casePath, generation);
    if (command === 'report') {
      output = report(entry);
    } else if (command === 'explain' || command === 'witness') {
      if (!/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(values.cycle)) {
        throw new Error('--cycle must use the decimal boot:cycle key');
      }
      if (command === 'explain') {
        output = explain(entry, values.cycle);
      } else {
        const input = resolveInput(values, 'witness');
        output = input.manifestPath
          ? witnessVolumeCycle(entry, input.manifestPath, values.cycle)
          : witnessCycle(entry, input.capturePath, values.cycle);
      }
    } else {
      const offset = values.offset === undefined ? 0 : unsigned(values.offset, 'offset');
      output = audit(entry, offset, limit ?? 100);
    }
  }
  process.stdout.write(JSON.stringify(output) + '\n');
}

try {
  run(process.argv.slice(2));
} catch (err) {
  process.stderr.write('station-trace: ' + err.message + '\n');
  process.exitCode = 1;
}
