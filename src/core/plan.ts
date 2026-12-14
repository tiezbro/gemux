import type { Plan, SouthInputs } from '../mcp/contracts.js'
import { redact } from '../sandbox/redactor.js'
import type { Progress } from './turn.js'

export function refuse(code: string, details?: unknown): never {
  throw Object.assign(new Error(code), { code, details })
}

/** The submitted order must already be executable. This also excludes cycles. */
export function checkPlan(plan: Plan) {
  const seen = new Set<string>()
  for (const { id, description, paths, depends_on = [] } of plan.steps) {
    if (seen.has(id) || !description.trim() || paths.length !== new Set(paths).size ||
        depends_on.some(dep => !seen.has(dep)) || new Set(depends_on).size !== depends_on.length) {
      refuse('INVALID_PLAN')
    }
    seen.add(id)
  }
  return {
    version: plan.version,
    steps: plan.steps.map(step => ({
      ...structuredClone(step), description: redact(step.description),
      ...(step.acceptance && { acceptance: redact(step.acceptance) }),
    })),
  }
}

export function checkRevision(previous: Plan, plan: Plan, progress: Progress) {
  for (const prior of previous.steps) {
    if (!prior.paths.length) continue
    const next = plan.steps.find(step => step.id === prior.id)
    if (!next || prior.paths.some(path => !next.paths.includes(path)) ||
        prior.depends_on?.some(id => !next.depends_on?.includes(id)) ||
        (prior.acceptance && !next.acceptance?.trim())) refuse('PLAN_SCOPE')
    // An existing receipt can never be assigned to a different objective.
    if ((progress.patches?.some(item => item.step_id === prior.id) ||
        progress.satisfied?.some(item => item.step_id === prior.id)) &&
        (next.description !== prior.description || next.paths.length !== prior.paths.length ||
          next.acceptance !== prior.acceptance)) refuse('PLAN_SCOPE')
  }
}

export function appliedSteps(plan: Plan | undefined, patches: NonNullable<Progress['patches']>) {
  const paths = new Map<string, Set<string>>()
  for (const patch of patches) {
    const targets = paths.get(patch.step_id) ?? new Set<string>()
    for (const path of patch.paths) targets.add(path)
    paths.set(patch.step_id, targets)
  }
  if (!plan) return [...paths.keys()]
  return [...paths.keys()].filter(id => {
    const step = plan.steps.find(step => step.id === id)
    return step && step.paths.every(path => paths.get(id)?.has(path))
  })
}

export function stepFor(progress: Progress, input: SouthInputs['safe_patch']) {
  const { plan, applied = [], completed = [] } = progress
  if (!plan) refuse('PLAN_REQUIRED')
  if (plan.version !== input.plan_version) refuse('STALE_PLAN')
  const step = plan.steps.find(item => item.id === input.step_id)
  if (!step) refuse('STEP_SCOPE')
  const satisfied = progress.satisfied?.map(item => item.step_id) ?? []
  if (satisfied.includes(step.id)) refuse('ALREADY_SATISFIED')
  if (step.depends_on?.some(id => !applied.includes(id) && !completed.includes(id) && !satisfied.includes(id))) {
    refuse('DEPENDENCY_PENDING')
  }
  if (input.edits.some(edit => !step.paths.includes(edit.path))) refuse('STEP_SCOPE')
  return step
}
