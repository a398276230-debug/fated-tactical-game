// Spatial rules use integer grid coordinates (x right, y down). These helpers
// read battle state but never modify it, including units, terrain and cover.
const EPSILON = 1e-9;
const CARDINAL = [[0, -1], [-1, 0], [1, 0], [0, 1]];
const DIAGONAL = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
const NEIGHBORS = [...CARDINAL, ...DIAGONAL];
const key = ({ x, y }) => `${x},${y}`;
const same = (a, b) => a.x === b.x && a.y === b.y;
const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const table = collection => Object.values(collection ?? {});
export const MAX_CELL_CAPACITY = 4;
export function unitCellCost(state, unit = {}) {
  if (unit?.noCellCost) return 0;
  const baseLength = Number(unit.bodyLengthM) || 1.7;
  const clusterCount = unit.cluster ? Math.max(1, Number(unit.cluster.count) || 1) : 1;
  const effectiveLength = unit.cluster ? baseLength * Math.sqrt(clusterCount) : baseLength;
  const ratio = effectiveLength / Math.max(1, Number(state.scale?.cellM) || 2);
  return ratio > 0.5 ? ratio <= 1 ? 2 : 4 : 1;
}
export function unitsAt(state, x, y, exceptId) {
  return table(state.units).filter(unit => unit.hp > 0 && !unit.fled && unit.x === x && unit.y === y && unit.id !== exceptId).sort(byId);
}
export function cellCapacity(state, x, y, exceptId) {
  return unitsAt(state, x, y, exceptId).reduce((sum, unit) => sum + unitCellCost(state, unit), 0);
}
export function canOccupy(state, x, y, unit, exceptId = unit?.id) {
  if (!isGround(state, { x, y }) || (state.scale?.cellM ?? 2) < 10 && coverAt(state, x, y)) return false;
  return cellCapacity(state, x, y, exceptId) + unitCellCost(state, unit) <= MAX_CELL_CAPACITY;
}

export const atBattleEdge = (state, {x, y}) => x === 0 || y === 0 || y === state.grid.length - 1 || x === state.grid[y]?.length - 1;

export function cellAt(state, x, y) {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) return undefined;
  return state.grid[y]?.[x];
}
export const elevation = (state, at) => (cellAt(state, at.x, at.y)?.z ?? 0) + (at.altitude ?? 0);
export const isGround = (state, at) => {
  const cell = cellAt(state, at.x, at.y);
  return Boolean(cell && cell.kind !== 'wall');
};
export const unitAt = (state, x, y, exceptId) => unitsAt(state, x, y, exceptId)[0];
export const coverAt = (state, x, y) => table(state.covers)
  .filter(cover => cover.hp > 0 && cover.x === x && cover.y === y).sort(byId)[0];
export const gridDistance = (a, b) => Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
export const distance3D = (state, a, b) => Math.hypot(b.x - a.x, b.y - a.y, elevation(state, b) - elevation(state, a));

// Floors allow one height level per edge, slopes allow two, walls allow none.
export function passableEdge(state, from, to) {
  if (!isGround(state, from) || !isGround(state, to)) return false;
  const slope = cellAt(state, from.x, from.y).kind === 'slope' || cellAt(state, to.x, to.y).kind === 'slope';
  return Math.abs(elevation(state, from) - elevation(state, to)) <= (slope ? 2 : 1);
}

export function canStep(state, from, to, { ignoreUnitId = from.id, diagonal = true } = {}) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const passable = at => from.altitude > 0 ? isGround(state, at) : passableEdge(state, from, at);
  if (gridDistance(from, to) !== 1 || !passable(to)) return false;
  const mover = state.units?.[ignoreUnitId] ?? from;
  const vacant = at => state.units?.[ignoreUnitId]
    ? canOccupy(state, at.x, at.y, mover, ignoreUnitId)
    : isGround(state, at) && !unitsAt(state, at.x, at.y).length && ((state.scale?.cellM ?? 2) >= 10 || !coverAt(state, at.x, at.y));
  if (!vacant(to)) return false;
  if (!dx || !dy) return true;
  // A diagonal must not cut a corner made by a wall, cover, unit or cliff.
  return diagonal && [{ x: from.x, y: to.y }, { x: to.x, y: from.y }].every(at =>
    vacant(at) && passable(at) && passableEdge(state, at, to));
}

// Forced displacement may leave a ledge. It can descend any height, while
// ascending and ordinary cliff traversal still require a normal passable edge.
export function canDisplaceStep(state, from, to, { ignoreUnitId = from.id } = {}) {
  if (Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y)) !== 1 || !isGround(state, to)) return false;
  const mover = state.units?.[ignoreUnitId] ?? from;
  return canOccupy(state, to.x, to.y, mover, ignoreUnitId)
    && (elevation(state, to) <= elevation(state, from) || passableEdge(state, from, to));
}

export function displacementDrop(state, from, to) {
  if ((from.altitude ?? 0) !== 0) return 0;
  const slope = [from, to].some(at => cellAt(state, at.x, at.y)?.kind === 'slope');
  const drop = elevation(state, from) - elevation(state, to);
  return drop > (slope ? 2 : 1) ? drop : 0;
}

export function displacementBlocker(state, unit, at) {
  if (!isGround(state, at)) return {};
  const cover = (state.scale?.cellM ?? 2) < 10 ? coverAt(state, at.x, at.y) : null;
  if (cover) return { cover };
  return cellCapacity(state, at.x, at.y, unit.id) + unitCellCost(state, unit) > MAX_CELL_CAPACITY
    ? { unit: unitsAt(state, at.x, at.y, unit.id)[0] } : {};
}

export function zoneContains(state, zone, at, { ignoreZ = false } = {}) {
  const coordinate = pt => Number.isFinite(pt?.x) && Number.isFinite(pt?.y);
  if (!zone?.area || !coordinate(at)) return false;
  const { shape, anchorUnitId, center, radius, innerRadius, rect, cells, z1, z2 } = zone.area;
  const anchor = anchorUnitId && Object.hasOwn(state.units, anchorUnitId) ? state.units[anchorUnitId] : null;
  if (zone.follow && anchorUnitId && (!anchor || anchor.hp <= 0 || anchor.fled)) return false;
  const height = pt => Number.isFinite(pt.z) ? pt.z : elevation(state, pt);
  if (!ignoreZ && (Number.isFinite(z1) || Number.isFinite(z2))) {
    const z = height(at);
    const both = Number.isFinite(z1) && Number.isFinite(z2);
    const low = both ? Math.min(z1, z2) : z1;
    const high = both ? Math.max(z1, z2) : z2;
    if ((Number.isFinite(low) && z < low) || (Number.isFinite(high) && z > high)) return false;
  }
  const origin = zone.follow ? anchor ?? center : center ?? anchor;
  if (shape === 'board') return state.grid[at.y]?.[at.x] != null;
  if (shape === 'cells') return cells?.some(cell => same(cell, at)) ?? false;
  if (shape === 'rect') return Boolean(rect && at.x >= Math.min(rect.x1, rect.x2) && at.x <= Math.max(rect.x1, rect.x2)
    && at.y >= Math.min(rect.y1, rect.y2) && at.y <= Math.max(rect.y1, rect.y2));
  if (!coordinate(origin)) return false;
  if (shape === 'single') return same(origin, at);
  const distance = Math.hypot(at.x - origin.x, at.y - origin.y, height(at) - height(origin));
  return distance <= radius && (shape === 'circle' || (shape === 'ring' && distance >= (innerRadius ?? 0)));
}

const activeZone = zone => zone.persistent || !(zone.remainingTurns <= 0);
const movementZones = state => state.elementalPhysics === 'off' ? [] : table(state.zones)
  .filter(zone => activeZone(zone) && Number.isFinite(zone.moveCost) && zone.moveCost > 1);

export function cellStepCost(state, mover, to, zones = movementZones(state)) {
  if ((mover?.altitude ?? 0) > 0) return 1;
  const at = { x: to.x, y: to.y, altitude: 0 };
  return zones.reduce((cost, zone) => zoneContains(state, zone, at) ? Math.max(cost, Math.min(zone.moveCost, 4)) : cost, 1);
}

function search(state, unit, limit, options, target) {
  if (!isGround(state, unit) || !(limit >= 0)) return [];
  const start = { x: unit.x, y: unit.y, altitude:unit.altitude, z: elevation(state, unit), cost: 0, previous: null };
  const zones = unit.altitude > 0 ? [] : movementZones(state);
  const distances = new Map([[key(start), 0]]), buckets = [[start]], reached = [];
  const stepOptions = { ignoreUnitId: unit.id, ...options };
  for (let cost = 0; cost < buckets.length; cost++) for (const from of buckets[cost] ?? []) {
    if (distances.get(key(from)) !== cost) continue;
    if (from !== start) reached.push(from);
    if (target && same(from, target)) return [from];
    if (from.cost + 1 > limit) continue;
    // Ground movement may enter an enemy-occupied cell, but that cell is a
    // mandatory stopping point (ZOC). Teleport/flight callers do not use this
    // BFS path, and altitude-separated enemies do not exert ground ZOC.
    if (from.cost > 0 && !options?.ignoreZoc && !unit?.noCellCost && unitsAt(state, from.x, from.y, unit.id)
      .some(other => !other.noCellCost && other.team !== unit.team && Math.abs(elevation(state, other) - elevation(state, from)) < 2)) continue;
    for (const [dx, dy] of stepOptions.diagonal === false ? CARDINAL : NEIGHBORS) {
      const to = { x: from.x + dx, y: from.y + dy, altitude:unit.altitude };
      const id = key(to);
      const nextCost = cost + cellStepCost(state, unit, to, zones);
      if (nextCost > limit || nextCost >= (distances.get(id) ?? Infinity) || !canStep(state, from, to, stepOptions) ||
        (options?.allowsStep && !options.allowsStep(from, to))) continue;
      distances.set(id, nextCost);
      (buckets[nextCost] ??= []).push({ ...to, z: elevation(state, to), cost: nextCost, previous: from });
    }
  }
  return target ? [] : reached;
}

const coords = ({ x, y, z }) => ({ x, y, z });
function unwind(last) {
  const path = [];
  for (let step = last; step.previous; step = step.previous) path.push(coords(step));
  return path.reverse();
}

/** Reachable destinations excluding the origin, in deterministic BFS order. */
export function reachableCells(state, unit, maxSteps = Infinity, options) {
  return search(state, unit, maxSteps, options).map(cell => ({ ...coords(cell), cost: cell.cost }));
}

/** Reachable destinations and their shortest paths (one BFS for all cells).
 * Optional allowsStep(from, to) can omit otherwise legal edges.
 */
export function movementOptions(state, unit, maxSteps = Infinity, options) {
  return search(state, unit, maxSteps, options).map(cell => ({ ...coords(cell), cost: cell.cost, path: unwind(cell) }));
}

/** The shortest path excludes the origin. Unreachable destinations return null. */
export function findPath(state, unit, target, maxSteps = Infinity, options) {
  const [last] = search(state, unit, maxSteps, options, target);
  return last ? unwind(last) : null;
}

/** All cells touched by the segment between tile centers, endpoints included.
 * At exact corner ties visit both side cells before entering the diagonal.
 */
export function supercoverLine(from, to) {
  if (![from.x, from.y, to.x, to.y].every(Number.isSafeInteger)) return [];
  let { x, y } = from;
  const dx = Math.abs(to.x - x), dy = Math.abs(to.y - y);
  const sx = Math.sign(to.x - x), sy = Math.sign(to.y - y);
  const cells = [{ x, y }];
  for (let ix = 0, iy = 0; ix < dx || iy < dy;) {
    // Compare crossing times as integer products to avoid floating-point ties.
    const nextX = (2 * ix + 1) * dy, nextY = (2 * iy + 1) * dx;
    if (nextX === nextY) {
      cells.push({ x: x + sx, y }, { x, y: y + sy });
      x += sx; y += sy; ix++; iy++;
    } else if (nextX < nextY) {
      x += sx; ix++;
    } else {
      y += sy; iy++;
    }
    cells.push({ x, y });
  }
  return cells;
}

/** Walls are opaque regardless of elevation; cover is handled separately. */
export function hasLOS(state, from, to, { ignoreObscure = false } = {}) {
  if (!isGround(state, from) || !isGround(state, to)) return false;
  const line = supercoverLine(from, to);
  if (!line.every(at => isGround(state, at))) return false;
  if (ignoreObscure || state.elementalPhysics === 'off' || same(from, to)) return true;
  const clouds = table(state.zones).filter(zone => zone.blocksLOS === true && activeZone(zone));
  if (!clouds.length) return true;
  const dx = to.x - from.x, dy = to.y - from.y;
  const z0 = elevation(state, from), dz = elevation(state, to) - z0;
  return !line.slice(1).some(at => {
    const t = ((at.x - from.x) * dx + (at.y - from.y) * dy) / (dx * dx + dy * dy);
    return clouds.some(zone => zoneContains(state, zone, { ...at, z: z0 + t * dz }));
  });
}

/** Row-major masks. Circles spread from impact; directed shapes spread from
 * origin, which is included for directed close-quarters effects. Angle is full aperture in degrees, line width
 * is the lateral half-width in cells. Range can also be a per-cell function.
 */
export function aoeCells(state, origin, target, options = {}) {
  const { shape = 'single', radius = 1.5, width = .6, angle,
    innerRadius = 0, facing = origin.facing, range = distance3D(state, origin, target), ignoreLOS = false, ignoreObscure = false, ignoreAimRange = false } = options;
  const limitAt = typeof range === 'function' ? range : () => range;
  const inRange = at => distance3D(state, origin, at) <= limitAt(at) + EPSILON;
  const canSee = (from, to) => ignoreLOS ? isGround(state, to) : hasLOS(state, from, to, { ignoreObscure });
  if (!canSee(origin, target) || (!ignoreAimRange && !inRange(target))) return [];
  if (shape === 'single' || radius < .5) return [{ x: target.x, y: target.y, z: elevation(state, target) }];
  const [dx, dy] = same(origin, target) ? (facing ?? [1, 0]) : [target.x - origin.x, target.y - origin.y];
  const aimLength = Math.hypot(dx, dy);
  if (shape !== 'circle' && shape !== 'ring' && (!aimLength || !['line', 'fan', 'cone'].includes(shape))) return [];
  const minCosine = Math.cos(Math.max(0, Math.min(360, angle ?? (shape === 'fan' ? 100 : 60))) * Math.PI / 360);
  const result = [];
  state.grid.forEach((row, y) => row.forEach((cell, x) => {
    const at = { x, y, z: cell.z };
    if (shape === 'circle' || shape === 'ring') {
      const distance = distance3D(state, target, at);
      if (distance <= radius + EPSILON && (shape !== 'ring' || (!same(target, at) && distance >= innerRadius - EPSILON)) && canSee(target, at)) result.push(at);
      return;
    }
    if (options.radius == null ? !inRange(at) : distance3D(state, origin, at) > radius + EPSILON) return;
    if (same(origin, at)) {
      result.push(at);
      return;
    }
    const vx = x - origin.x, vy = y - origin.y;
    const forward = (vx * dx + vy * dy) / aimLength;
    const inside = shape === 'line'
      ? forward > 0 && Math.abs(vx * dy - vy * dx) / aimLength <= width + EPSILON
      : forward / Math.hypot(vx, vy) >= minCosine - EPSILON;
    if (inside && canSee(origin, at)) result.push(at);
  }));
  return result;
}

/** Intact cover can shield a clear ray or stand near the defender on the
 * incoming side. A shooter >=2 elevations above the cover sees over it.
 */
export function coverBetween(state, from, to, options) {
  if (same(from, to) || !hasLOS(state, from, to, options)) return null;
  const ray = new Set(supercoverLine(from, to).slice(1, -1).map(key));
  const targetZ = elevation(state, to), sourceZ = elevation(state, from);
  const dx = from.x - to.x, dy = from.y - to.y, squaredLength = dx * dx + dy * dy;
  const covers = table(state.covers).filter(cover => {
    if (cover.hp <= 0 || !(cover.cover > 0) || same(cover, from) || !isGround(state, cover)) return false;
    // At large scales a cover entry is regional terrain, not a solid blocker;
    // it protects occupants of its own cell and rays crossing the region.
    const cellM = Number(state.scale?.cellM) || 2;
    if (cellM >= 10 && same(cover, to)) {
      const limit = cellM * (cover.cover >= 5 ? 1 : .5);
      return Number(to.bodyLengthM ?? 1.7) <= limit ? cover : false;
    }
    if (same(cover, to)) return false;
    const cx = cover.x - to.x, cy = cover.y - to.y;
    const fraction = (cx * dx + cy * dy) / squaredLength;
    if (fraction <= 0 || fraction >= 1) return false;
    const z = elevation(state, cover);
    if (sourceZ - z >= 2 || targetZ - z >= 2 || targetZ + (sourceZ - targetZ) * fraction - z >= 2) return false;
    const adjacentIncoming = gridDistance(cover, to) === 1 &&
      (!cx || Math.sign(cx) === Math.sign(dx)) && (!cy || Math.sign(cy) === Math.sign(dy));
    return ray.has(key(cover)) || (adjacentIncoming && hasLOS(state, cover, to, options));
  });
  return covers.sort((a, b) => b.cover - a.cover || distance3D(state, a, to) - distance3D(state, b, to) || byId(a, b))[0] ?? null;
}

/** Unit-facing vectors use the same orientation as grid coordinates. */
export function facingToward(from, to) {
  const dx = to.x - from.x, dy = to.y - from.y;
  return [dx === 0 ? 0 : Math.sign(dx), dy === 0 ? 0 : Math.sign(dy)];
}

export function facingArc(defender, attacker) {
  const [fx, fy] = defender.facing ?? [1, 0];
  const dx = attacker.x - defender.x, dy = attacker.y - defender.y;
  const length = Math.hypot(dx, dy) * Math.hypot(fx, fy);
  if (!length) return 'front';
  const cosine = (dx * fx + dy * fy) / length;
  return cosine < -.5 ? 'back' : cosine < .5 ? 'side' : 'front';
}

export function flankPosition(attacker, defender) {
  const arc = facingArc(defender, attacker);
  return arc === 'back' ? 'rear' : arc;
}

/** A living ally on an opposing side of an adjacent, visible defender. */
export function isFlanked(state, attacker, defender, options) {
  const adjacent = unit => !same(unit, defender) && gridDistance(unit, defender) === 1 &&
    Math.abs(elevation(state, unit) - elevation(state, defender)) <= 1 && hasLOS(state, unit, defender, unit === attacker ? options : undefined);
  if (!adjacent(attacker)) return false;
  const dx = attacker.x - defender.x, dy = attacker.y - defender.y;
  return table(state.units).some(ally => ally.hp > 0 && !ally.fled && ally.id !== attacker.id && ally.team === attacker.team &&
    adjacent(ally) && dx * (ally.x - defender.x) + dy * (ally.y - defender.y) < 0);
}
