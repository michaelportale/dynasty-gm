/**
 * SYNTHETIC: an invented eight-team league after 13 weeks, by roster 1 to 8.
 * The recon tests and the demo page both start from these rows, so a test of
 * them is a test of what the demo shows. Nothing here comes from a real league.
 */
export type Row = readonly [wins: number, ties: number, pointsFor: number];
/** 13 weeks of four games: 52 games, so 52 wins. */
export const STANDINGS: readonly Row[] = [
  [10, 0, 1550],
  [9, 0, 1500],
  [7, 0, 1460],
  [6, 0, 1420],
  [6, 0, 1330],
  [5, 0, 1310],
  [5, 0, 1410],
  [4, 0, 1300],
];
