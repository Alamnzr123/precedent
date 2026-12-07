// sim/stats.mjs — lever analysis, mirrored 1:1 by db/campaign_ops.sql :: v_lever_lift
import { SEGMENTS, ANGLES, CHANNELS, SLOTS } from "./world.mjs";
export const LEVERS = { angle: ANGLES, channel: CHANNELS, slot: SLOTS };

// Same logic the Analyst will run in SQL (db/campaign_ops.sql :: v_lever_lift):
// each arm vs the rest of its lever, within a segment, two-proportion z-test.
export function leverStats(sends) {
  const rows = [];
  for (const seg of SEGMENTS) for (const [lever, values] of Object.entries(LEVERS)) {
    const s = sends.filter((x) => x.segment === seg);
    const nAll = s.length, cAll = s.filter((x) => x.converted).length;
    for (const value of values) {
      const a = s.filter((x) => x[lever] === value);
      const n = a.length, conv = a.filter((x) => x.converted).length;
      if (n === 0 || n === nAll) continue;
      const rate = conv / n, rest = (cAll - conv) / (nAll - n), pp = cAll / nAll;
      const z = (rate - rest) / Math.sqrt(pp * (1 - pp) * (1 / n + 1 / (nAll - n)));
      rows.push({ segment: seg, lever, value, n, conv, rate, lift: rest ? rate / rest - 1 : NaN, z });
    }
  }
  return rows;
}

export function rankings(stats) {
  const r = {};
  for (const seg of SEGMENTS) {
    r[seg] = {};
    for (const lever of Object.keys(LEVERS)) {
      r[seg][lever] = stats
        .filter((x) => x.segment === seg && x.lever === lever && x.n >= 50)
        .sort((a, b) => b.rate - a.rate)
        .map((x) => x.value);
    }
  }
  return r;
}

