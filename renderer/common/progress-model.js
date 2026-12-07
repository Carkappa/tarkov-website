// Progress page (web fork): how far you are, and which quests you can do right now.
// Pure functions over the quest data + your progress sets, so they can be tested without a page.
//
// About "available now": tarkov.dev's unlock data is incomplete since 1.0 (many quests list no
// level or prerequisites), so on top of prerequisites / level / faction / trader loyalty we use
// the quest lines: in a numbered series only the next unfinished step counts as available.
import { nextStepOf } from './quest-lines.js';

/** Event quests (the finished Halloween event) don't count toward progress or show as available. */
export function isEventQuest(task) {
  return /^Halloween\b/i.test(String((task && task.name) || ''));
}

/** Quests only the Chinese wiki knows about: no unlock data at all. */
export function isWikiOnlyQuest(task) {
  return Boolean(task && task._eftarkov);
}

/**
 * Are a quest's prerequisites met?
 * tarkov.dev says which state each prerequisite must be in: "complete" (usual), "active"
 * (unlocks as soon as the earlier quest is accepted) or "failed" (branching quests).
 * Prerequisites we don't have in the data can't be checked, so they don't block.
 */
export function prereqsMet(task, { done, checked, ignored, known }) {
  const reqs = task.requiresStatus && task.requiresStatus.length
    ? task.requiresStatus
    : (task.requires || []).map((id) => ({ task: id, status: ['complete'] }));
  return reqs.every((r) => {
    if (!r || !r.task || (known && !known.has(r.task))) return true;
    const statuses = Array.isArray(r.status) && r.status.length ? r.status : ['complete'];
    return statuses.some((s) => {
      if (s === 'complete') return done.has(r.task);
      if (s === 'active') return checked.has(r.task) || done.has(r.task);
      if (s === 'failed') return ignored.has(r.task);
      return false;
    });
  });
}

/** Trader loyalty requirements; a trader whose level you haven't set doesn't block. */
export function loyaltyMet(task, traderLevels) {
  return (task.traderLevels || []).every((r) => {
    const have = Number(traderLevels && traderLevels[r.trader]) || 0;
    return !have || have >= (Number(r.level) || 1);
  });
}

/**
 * Steps of numbered quest lines that aren't the next one to do: they can't be available yet.
 * Lines grouped only by name ("The Huntsman Path - …", not sequential) don't block anything.
 */
export function laterLineSteps(lines, done, ignored) {
  const blocked = new Set();
  for (const line of lines || []) {
    if (!line || line.sequential === false || (line.tasks || []).length < 2) continue;
    const next = nextStepOf(line, done, ignored);
    for (const t of line.tasks) {
      if (t === next) continue;
      const ids = t.ids && t.ids.length ? t.ids : [t.id];
      if (ids.some((id) => done.has(id) || ignored.has(id))) continue;
      for (const id of ids) blocked.add(id);
    }
  }
  return blocked;
}

/**
 * @param {object[]} tasks all quests
 * @param {object} p
 *   done / checked / ignored: Sets of quest ids (completed / tracked = in progress / skipped or failed)
 *   level: your level (0 = unknown: no level filter)
 *   faction: 'BEAR' | 'USEC' | null (null = count both factions' quests)
 *   traderLevels: { [traderId]: loyalty level } (missing = don't filter by that trader)
 *   lines: quest lines (buildQuestLines) to keep series in order
 * @returns {{ total, done, failed, kappa: {done,total}, traders: Map<traderId,{done,total}>,
 *            available: {task, active:boolean}[] }}
 */
export function computeProgress(tasks, { done, checked, ignored, level = 0, faction = null, traderLevels = {}, lines = null }) {
  const list = (tasks || []).filter((t) => t && t.id);
  const known = new Set(list.map((t) => t.id));
  const blocked = lines ? laterLineSteps(lines, done, ignored) : new Set();
  const out = { total: 0, done: 0, failed: 0, kappa: { done: 0, total: 0 }, traders: new Map(), available: [] };
  for (const t of list) {
    if (isEventQuest(t)) continue;
    if (faction && t.faction && t.faction !== faction) continue;
    const isDone = done.has(t.id);
    const isIgnored = ignored.has(t.id);
    out.total += 1;
    if (isDone) out.done += 1;
    if (isIgnored) out.failed += 1;
    if (t.kappa) {
      out.kappa.total += 1;
      if (isDone) out.kappa.done += 1;
    }
    const tr = out.traders.get(t.trader) || { done: 0, total: 0 };
    tr.total += 1;
    if (isDone) tr.done += 1;
    out.traders.set(t.trader, tr);
    if (isDone || isIgnored) continue;
    const active = checked.has(t.id);
    // Quests you're tracking always show: you're doing them.
    if (!active) {
      if (isWikiOnlyQuest(t)) continue;
      if (blocked.has(t.id)) continue;
      if (level > 0 && (Number(t.level) || 0) > level) continue;
      if (!loyaltyMet(t, traderLevels)) continue;
      if (!prereqsMet(t, { done, checked, ignored, known })) continue;
    }
    out.available.push({ task: t, active });
  }
  return out;
}
