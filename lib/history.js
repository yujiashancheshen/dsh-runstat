/**
 * Cross-run memory for rule 12: per skill, the script fingerprints each past
 * run produced. Only hashes and dates are stored — never script text, paths or
 * arguments.
 *
 * Stored as one small JSON file under `$DSH_HOME/runstat/` (default `~/.dsh`).
 * Every failure is swallowed: without history, rule 12 simply does not fire.
 *
 * @module @local/dsh-runstat/history
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Most runs kept per skill. */
export const RUNS_PER_SKILL = 20;

/**
 * @param {object} [env] - environment (injectable for tests).
 * @returns {string} the store path.
 */
export function historyPath(env = process.env) {
  if (typeof env.RUNSTAT_HISTORY === 'string' && env.RUNSTAT_HISTORY.length > 0) return env.RUNSTAT_HISTORY;
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.length > 0 ? env.DSH_HOME : join(homedir(), '.dsh');
  return join(home, 'runstat', 'fingerprints.json');
}

/**
 * @param {string} path - store path.
 * @returns {{ v: number, skills: Record<string, object[]> }} the store.
 */
function load(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && parsed.skills !== null && typeof parsed.skills === 'object') return parsed;
  } catch {
    /* missing or unreadable: start empty */
  }
  return { v: 1, skills: {} };
}

/**
 * Earlier runs of one skill, excluding the run identified by `runKey`.
 *
 * @param {string | null} skill - skill name.
 * @param {string} runKey - this run's key (so a re-confirmed run is not its own history).
 * @param {string} [path] - store path.
 * @returns {object[] | null} `[{ key, at, fps }]`, or null when none.
 */
export function readHistory(skill, runKey, path = historyPath()) {
  if (typeof skill !== 'string' || skill.length === 0) return null;
  const runs = (load(path).skills[skill] ?? []).filter((run) => run.key !== runKey);
  return runs.length === 0 ? null : runs;
}

/**
 * Record (or replace) one run's fingerprints for a skill.
 *
 * @param {string | null} skill - skill name.
 * @param {string} runKey - this run's key.
 * @param {string[]} fps - script fingerprints seen in the run.
 * @param {number} at - epoch ms.
 * @param {string} [path] - store path.
 * @returns {boolean} whether it was written.
 */
export function recordRun(skill, runKey, fps, at, path = historyPath()) {
  if (typeof skill !== 'string' || skill.length === 0) return false;
  const unique = [...new Set(fps.filter((fp) => typeof fp === 'string'))];
  if (unique.length === 0) return false;
  try {
    const store = load(path);
    const runs = (store.skills[skill] ?? []).filter((run) => run.key !== runKey);
    runs.push({ key: runKey, at, fps: unique });
    store.skills[skill] = runs.slice(-RUNS_PER_SKILL);
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(store));
    renameSync(temp, path);
    return true;
  } catch {
    return false;
  }
}
