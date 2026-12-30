// What steps really took against their guesses, for the readout (#571). A module of its own, small enough for the read
// worker to load (src/off-thread-reads.ts, #3156).
import type { DatabaseSync } from 'node:sqlite';
import { STEP_RATIO } from './db-rows.ts';

/**
 * Working minutes over guessed minutes, summed over the newest STEP_RATIO.recent finished steps with a guess. The
 * scheme's own once it has STEP_RATIO.scheme of them, else every scheme's, and 1 until there are STEP_RATIO.least
 * anywhere. A sum, not the median step's ratio: that undershoots whole plans (progress-estimates-2026-11 report).
 */
export function stepRatio(db: DatabaseSync, projectId: number): number {
  // Across every scheme, CROSS JOIN reads the newest steps off their index and stops. One scheme's is left to SQLite: a
  // quiet one's would walk every scheme's steps looking for enough of its own (#3086).
  const sum = (join: 'JOIN' | 'CROSS JOIN', where: string, ...args: number[]) =>
    db
      .prepare(`SELECT COUNT(*) AS n, SUM(work_ms) AS work, SUM(estimate) AS guess FROM (
      SELECT s.work_ms, s.estimate FROM step_times s ${join} tickets t ON t.id = s.ticket_id WHERE s.estimate IS NOT NULL AND s.work_ms <= ${STEP_RATIO.longestMs} ${where}
      ORDER BY s.finished_at DESC LIMIT ${STEP_RATIO.recent})`)
      .get(...args) as { n: number; work: number | null; guess: number | null };
  const own = sum('JOIN', 'AND t.project_id = ?', projectId);
  const pick = own.n >= STEP_RATIO.scheme ? own : sum('CROSS JOIN', '');
  const ratio = pick.n >= STEP_RATIO.least && pick.guess ? pick.work! / 60_000 / pick.guess : 1;
  return ratio > 0 ? ratio : 1;
}
