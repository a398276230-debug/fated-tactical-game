import {
  diagnosticTitle,
  existingEffectReceipts,
  identifiesWarning,
  mechanicFingerprint,
  missingDispositions,
  readUnresolvedDiagnostics,
  resolvedDiagnostics,
} from './resolved-warnings.js';
import {
  normalizationOperations,
  normalizationRepairAllowed,
  readNarrativeExemptions,
} from './normalization-batches.js';
import { parseAIResponse, stripReasoningBlocks } from './overlay-ai.js';
import { entryRoot as rootPath } from './normalization-replay.js';
import { applyPatch as defaultApplyPatch, fingerprintAt, formatRejectedItem, partitionNormalizationPatch } from './overlay-patch.js';

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

export function rejectedWarning(item, warning) {
  if (Array.isArray(item.op?.resolves) && item.op.resolves.length) {
    return item.op.resolves.some(reference => identifiesWarning(reference, warning));
  }
  return warning.originPath && (item.path === warning.originPath || item.path?.startsWith(`${warning.originPath}/`));
}

export function repairWarnings(accepted = {}) {
  const output = [];
  const seen = new Set();
  for (const warning of [...(accepted.repairWarnings ?? []), ...(accepted.missingWarnings ?? accepted.missing ?? [])]) {
    const key = JSON.stringify([warning?.unitId ?? null, warning?.originPath ?? null, warning?.message ?? '']);
    if (!seen.has(key)) { seen.add(key); output.push(warning); }
  }
  return output;
}

function templateSummary(state, path) {
  const value = JSON.parse(fingerprintAt(state, path) ?? 'null');
  if (!value || typeof value !== 'object') return '';
  const mods = Array.isArray(value.mods) ? value.mods.map(mod => mod?.stat ?? mod?.kind ?? '?').join(',') : '';
  const hooks = Array.isArray(value.rules) ? value.rules.map(rule => rule?.hook ?? rule?.kind ?? '?').join(',') : '';
  return `；liveState已有模板摘要：name=${value.name ?? ''}, category=${value.category ?? ''}, stackMode=${value.stackMode ?? ''}, maxStacks=${value.maxStacks ?? ''}, mods=[${mods}], hooks=[${hooks}]。若机制一致请删去 add 直接引用，若属本角色专属机制请改用带前缀的新 ID 并同步更新本批引用`;
}

function conflictRepairError(rejected, current) {
  if (!rejected.length) return null;
  const message = rejected.map(item => {
    const detail = formatRejectedItem(item, current);
    return /^共享模板定义冲突：\/(?:statusTemplates|skills)\//.test(item.reason ?? '')
      ? `${detail}${templateSummary(current, item.path)}` : detail;
  }).join('；');
  return Object.assign(new Error(message), { raw: JSON.stringify(rejected.map(item => item.op)) });
}

/**
 * Evaluate one model response against the live normalization state.
 * This is the sole production acceptance path used by the overlay and corpus harness.
 * It does not persist or mount state; callers perform those domain-specific effects.
 */
export function acceptNormalizationResponse({
  reply,
  snapshot,
  sent,
  unitIds,
  current,
  baseline,
  existingOps = [],
  createdTemplates = new Map(),
  records = {},
  sourceFor = () => undefined,
  duplicateOperations = operation => [],
  apply = defaultApplyPatch,
  validate = () => {},
  normalize = state => state,
  strictNormalization = false,
}) {
  const { data, parseError } = parseAIResponse(reply, { strictNormalization });
  const explicitUnresolved = Array.isArray(data?.unresolved) && data.unresolved.length > 0;
  const explicitNarrative = Array.isArray(data?.narrative) && data.narrative.length > 0;
  if (isObject(data) && !Object.hasOwn(data, 'patch') && (explicitUnresolved || explicitNarrative || Array.isArray(data.existing) && data.existing.length)) data.patch = [];
  if (!Array.isArray(data?.patch)) {
    const error = new Error(`模型未返回有效的战局补丁${parseError ? `：${parseError}` : ''}`);
    const source = typeof reply === 'string' ? stripReasoningBlocks(reply) : '';
    error.raw = /^[\s<]*(?:```(?:json)?\s*)?[{[]/i.test(source)
      ? source.slice(source.search(/[{[]/)) : undefined;
    throw error;
  }

  const raw = JSON.stringify(data, null, 2);
  try {
    const { matched: notes, invalid: unmatchedNotes } = readUnresolvedDiagnostics(data.unresolved, sent, { strict: strictNormalization });
    const conflicts = [];
    const expand = operation => [operation, ...duplicateOperations(operation)];
    const rebasedPatch = data.patch.flatMap((operation, index) => {
      if (typeof operation?.path !== 'string') return [operation];
      try {
        const accepted = normalizationOperations([operation], snapshot, current, createdTemplates, fingerprintAt);
        if (accepted.length) normalizationOperations(duplicateOperations(operation), snapshot, current, createdTemplates, fingerprintAt);
        return accepted;
      } catch (error) {
        conflicts.push({ index, op: operation, path: operation.path, reason: error.message });
        return [];
      }
    });
    const partition = partitionNormalizationPatch({
      liveState: current,
      baselineState: baseline,
      existingOps,
      rawPatch: rebasedPatch,
      sentWarnings: sent,
      conflictingDefinitions: conflicts
        .filter(item => item.op.op === 'add' && /^\/(?:customElements|skills|statusTemplates)\/[^/]+$/.test(item.path))
        .map(item => item.path),
      allowedUnitIds: unitIds,
      expand,
      apply,
      validate,
      normalize,
    });
    const rejected = [...conflicts, ...partition.rejected];
    const blockedWarnings = new Set(sent.filter(warning => rejected.some(item => rejectedWarning(item, warning))));
    const eligibleWarnings = strictNormalization ? sent : sent.filter(warning => !blockedWarnings.has(warning));
    const repairError = conflictRepairError(rejected, current);

    data.patch = partition.accepted.map(item => item.op);
    const operationsToApply = data.patch;
    const paths = [...new Set(operationsToApply.flatMap(expand).map(operation => rootPath(operation.path)))];
    let next = current;
    const changedAtApply = new Map();
    const mechanicChanges = new Set();
    const noOps = [];
    const noOpOperations = new Set();
    for (const operation of operationsToApply) {
      const parentPath = operation.path.slice(0, operation.path.lastIndexOf('/'));
      const path = operation.op === 'replace' || !fingerprintAt(next, parentPath)?.startsWith('[')
        ? operation.path : parentPath;
      const before = fingerprintAt(next, path);
      const mechanicBefore = strictNormalization ? mechanicFingerprint(next, path, fingerprintAt) : undefined;
      const copies = expand(operation);
      const nextState = apply(next, copies, true);
      const after = fingerprintAt(nextState, path);
      if (after !== before) changedAtApply.set(operation, { path, after });
      else if (copies.every(copy => fingerprintAt(next, rootPath(copy.path)) === fingerprintAt(nextState, rootPath(copy.path)))) {
        noOps.push(operation.path);
        if (strictNormalization) noOpOperations.add(operation);
      }
      next = nextState;
      if (strictNormalization && mechanicBefore !== mechanicFingerprint(next, path, fingerprintAt)) mechanicChanges.add(operation);
    }
    const changed = new Set(paths.filter(path => fingerprintAt(next, path) !== fingerprintAt(current, path)));
    // A no-op must not appear in the persisted patch merely because a sibling changed its carrier.
    const effective = operationsToApply.filter(operation => !noOpOperations.has(operation) && expand(operation).some(copy => changed.has(rootPath(copy.path))));
    const patch = effective.flatMap(({ resolves, ...operation }) => expand(operation));
    const changedOperations = effective.filter(operation => {
      const change = changedAtApply.get(operation);
      if (!change || fingerprintAt(current, change.path) === fingerprintAt(next, change.path)) return false;
      if (change.path === operation.path) {
        const final = fingerprintAt(next, change.path);
        if (final === change.after) return true;
        if (operation.op !== 'add' || !Array.isArray(operation.value) || !operation.value.length) return false;
        const array = JSON.parse(final ?? 'null');
        if (!Array.isArray(array)) return false;
        const remaining = array.map(value => JSON.stringify(value));
        return operation.value.every(value => {
          const index = remaining.indexOf(JSON.stringify(value));
          if (index < 0) return false;
          remaining.splice(index, 1);
          return true;
        });
      }
      const array = JSON.parse(fingerprintAt(next, change.path) ?? 'null');
      const values = Array.isArray(operation.value) ? operation.value : [operation.value];
      return operation.op === 'remove' ? fingerprintAt(next, change.path) === change.after
        : Array.isArray(array) && values.every(expected => array.some(value => JSON.stringify(value) === JSON.stringify(expected)));
    });
    const receiptOperations = changedOperations.filter(op => !strictNormalization || mechanicChanges.has(op));
    if (strictNormalization) for (const op of operationsToApply) {
      if (Array.isArray(op.resolves) && op.resolves.length && !receiptOperations.includes(op)) {
        unmatchedNotes.push(`resolves 没有实质机制变更：${op.path}`);
      }
    }
    const solved = resolvedDiagnostics(eligibleWarnings, records, receiptOperations, notes);
    const { matched: narrative, invalid: invalidNarrative } = readNarrativeExemptions(data.narrative, eligibleWarnings,
      sourceFor, { solved, unresolved: notes, strict: strictNormalization });
    unmatchedNotes.push(...invalidNarrative);
    if (!strictNormalization && operationsToApply.length && !patch.length && !narrative.length && !data.existing?.length && !notes.some(note => note.warning && note.detail)) {
      throw new Error('模型返回的补丁没有改变战局');
    }

    let before;
    if (patch.length || data.existing?.length) before = apply(baseline, existingOps, true);
    const verified = (Array.isArray(data.existing) ? data.existing : []).flatMap((receipt, index) => {
      try {
        const [entry] = existingEffectReceipts([receipt], sent, baseline, before, current, fingerprintAt);
        const { warning, path, fingerprint } = entry;
        if ((!strictNormalization && blockedWarnings.has(warning)) || notes.some(note => note.warning === warning)
          || narrative.some(note => note.warning === warning) || fingerprintAt(next, path) !== fingerprint) throw new Error('已有实现与本批处理结果冲突');
        if (!solved.includes(warning)) solved.push(warning);
        return [entry];
      } catch {
        unmatchedNotes.push(`第 ${index + 1} 条已有实现说明未通过核对`);
        return [];
      }
    });
    if (data.existing !== undefined && !Array.isArray(data.existing)) unmatchedNotes.push('未能读取模型的已有实现说明');
    const missing = missingDispositions(sent, solved, notes, narrative);
    const repair = missing.filter(warning => blockedWarnings.has(warning));
    if (strictNormalization && !effective.length && !solved.length && !notes.some(note => note.detail) && !narrative.length) {
      throw incompleteNormalization({ missing, rejected, repairError, unmatchedNotes, noOps }, '本批没有可落盘的合法结果');
    }
    if (!strictNormalization && missing.length && !patch.length && !verified.length && !notes.some(note => note.detail) && !narrative.length && !rejected.length && !unmatchedNotes.length) {
      const error = new Error(`模型没有提交任何可核销结果，仍缺 ${missing.length} 项：${missing.map(w => `${w.originPath ?? w.unitId}「${diagnosticTitle(w)}」`).join('、')}`);
      error.missingCoverage = true; error.missingWarnings = missing; throw error;
    }
    if (!strictNormalization && missing.length && !patch.length && !repair.length && !unmatchedNotes.length && !verified.length
      && !notes.some(note => note.detail) && !narrative.length) {
      const error = new Error(`本批漏答 ${missing.length} 项：${missing.map(w => `${w.originPath ?? w.unitId}「${diagnosticTitle(w)}」`).join('、')}。本批尚未写入；保留已完成的补丁，重新提交完整结果。已实现的效果请在实际修改的操作上补 resolves；只创建依赖模板还须接回原技能。其余逐项写 unresolved 并说明原因，纯叙事才写 narrative。`);
      error.missingCoverage = true; error.missingWarnings = missing; throw error;
    }
    for (const note of notes) {
      const path = note.warning?.originPath;
      if (!note.detail || !path) continue;
      note.evidence = receiptOperations.flatMap(op => {
        if (op.op === 'remove' || !Array.isArray(op.resolves) || !op.resolves.some(ref => identifiesWarning(ref, note.warning)
          && sent.filter(w => identifiesWarning(ref, w)).length === 1)) return [];
        return ['rules','mods','pools','damage','heal'].flatMap(field => {
          const pointer = `${path}/${field}`;
          if (op.path !== path && op.path !== pointer && !op.path.startsWith(`${pointer}/`)) return [];
          const value = fingerprintAt(next, pointer);
          return value !== undefined && value !== '[]' && value !== '{}' && value !== fingerprintAt(current, pointer) ? [[pointer, value]] : [];
        });
      });
    }
    if (strictNormalization) data.patch = effective;
    return { data, notes, unmatchedNotes, noOps: strictNormalization ? noOps : [], current, next, baseline, before, rebasedPatch, conflicts, partition, rejected,
      blockedWarnings, eligibleWarnings, repairWarnings: repair, repairError, qualityNotices: partition.qualityNotices ?? [], operationsToApply, effective, patch,
      changedOperations, solved, narrative, verified, missing, missingWarnings: missing,
      explicitUnresolved, explicitNarrative, accepted: effective.length };
  } catch (error) {
    error.raw ??= raw;
    throw error;
  }
}

const titles = list => list.map(w => `${w.originPath ?? w.unitId}「${diagnosticTitle(w)}」`).join('、');
const hasIssues = result => repairWarnings(result).length || result.rejected?.length || result.unmatchedNotes?.length || result.noOps?.length;

function incompleteNormalization(result, heading) {
  const pending = repairWarnings(result);
  const reasons = [pending.length && `未完成核销 ${pending.length} 项：${titles(pending)}`,
    result.repairError && `补丁拒收：${result.repairError.message}`,
    result.unmatchedNotes?.length && `收据未通过：${result.unmatchedNotes.join('；')}`,
    result.noOps?.length && `补丁无变化：${result.noOps.join('、')}`].filter(Boolean);
  return Object.assign(new Error([heading, ...reasons].join('。')), { missingWarnings: pending });
}

export async function runNormalizationRepair({ batch, index, result, commit, request, onRepair = () => {}, repairAllowed = normalizationRepairAllowed }) {
  let accepted, repaired, initialError;
  try { accepted = commit(batch, result); }
  catch (error) { initialError = error; }
  const pending = accepted ? repairWarnings(accepted) : initialError.missingWarnings ?? result?.sent ?? batch.warnings;
  if (!pending.length || !repairAllowed({ attempts: 0 })) {
    if (initialError) throw initialError;
    const failure = hasIssues(accepted) ? incompleteNormalization(accepted, '本批仍有未处理错误') : undefined;
    return { accepted, repairAttempts: 0, failure };
  }
  const revisedBatch = { ...batch, warnings: pending };
  const rejected = pending.filter(warning => accepted?.repairWarnings?.includes(warning));
  const correction = new Error([
    accepted && '已通过的结果已保留在当前状态中，不要重复提交；同载体追加用 /-。',
    `只修以下 ${pending.length} 项：${titles(pending)}。`,
    rejected.length && `校验被拒：${titles(rejected)}。`,
    ...((accepted?.rejected ?? []).filter(item => pending.some(warning => rejectedWarning(item, warning)))
      .map(item => `${item.path}：${item.reason}`)),
    '检查漏答、无效收据和无实质变化的操作，仅对这次列出的词条补答。',
    initialError && !initialError.missingWarnings && initialError.message,
  ].filter(Boolean).join('\n'));
  const kind = accepted ? 'rejected-or-missing' : 'initial';
  onRepair({ kind, batch: revisedBatch, correction, attempts: 1 });
  let failure;
  try {
    const revised = await request(revisedBatch, index, correction);
    repaired = commit(revisedBatch, revised);
    if (hasIssues(repaired)) failure = incompleteNormalization(repaired, '子集返修未完成');
  } catch (error) {
    if (!accepted || error.name === 'AbortError') throw error;
    failure = Object.assign(new Error(`子集返修失败：${titles(pending)}。${error.message}`, { cause: error }),
      { missingWarnings: error.missingWarnings ?? pending, raw: error.raw });
  }
  if (failure) onRepair({ kind: 'failed', error: failure, batch: revisedBatch, correction, attempts: 1 });
  if (!accepted) return { accepted: repaired, repairAttempts: 1, failure };
  return { accepted, repaired, repairAttempts: 1, failure };
}

