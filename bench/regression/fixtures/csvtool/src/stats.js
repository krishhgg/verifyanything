/** Count, sum, mean, min, and max of a list of numbers. */
export function stats(values) {
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const count = values.length;
  return { count, sum, mean: count ? sum / count : NaN, min: count ? min : NaN, max: count ? max : NaN };
}
