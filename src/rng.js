// Seeded PRNG (mulberry32). Deterministic, fast, no external deps.
// Given the same numeric seed, produces the same sequence of floats in [0,1) forever.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Derive a numeric seed from a string (simple FNV-1a), so callers can pass
// human-readable seeds ("gen3-match7") and still get reproducible int seeds.
export function seedFromString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Integer in [0, n)
export function randInt(rng, n) {
  return Math.floor(rng() * n);
}
