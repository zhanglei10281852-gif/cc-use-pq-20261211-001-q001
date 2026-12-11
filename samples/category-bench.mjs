import { adc, boot, begin, end, frame, kind, sync, EPOCH } from './bench.mjs';

/**
 * A compact, fully valid single acquisition used to construct gap, missing
 * volume and frame-corruption fixtures in tests:
 *   BOOT, SYNC, BEGIN(60), dark ADC, two light ADCs, SEAL(60).
 * Frame offsets (3 channels, 12-byte ADC payload, 36-byte ADC frames):
 *   boot [0,32) sync [32,68) begin [68,104) dark [104,140)
 *   light1 [140,176) light2 [176,212) seal [212,240)
 */
export function buildCategoryStream() {
  return Buffer.concat([
    frame(kind.boot, 0, 0, boot()),
    frame(kind.sync, 1, 1, sync(EPOCH, 250)),
    frame(kind.begin, 2, 2, begin(60)),
    frame(kind.adc, 3, 3, adc(60, 0, [10, 10, 10])),
    frame(kind.adc, 4, 4, adc(60, 1, [30, 15, 35])),
    frame(kind.adc, 5, 5, adc(60, 2, [30, 15, 35])),
    frame(kind.seal, 6, 6, end(60))
  ]);
}
