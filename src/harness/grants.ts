import type { Session } from "../session.js";
import { firstMatchingRule, type PermissionRule, type RuleCall } from "./claude-permissions.js";
import type { PermissionScope } from "./tool.js";

/**
 * Turn-scoped skill activations and temporary permission grants (SA-86).
 *
 * - A {@link SkillActivation} records "skill X was loaded in turn T" (with the
 *   innermost already-active skill as its parent, so nested loads can be
 *   traced). Activations live only for the prompt turn that created them.
 * - A {@link TemporaryGrant} is an allow that is **not** a remembered
 *   ("always") decision: it never touches `session.permissions`, is bound to a
 *   turn (and optionally an activation), and is dropped with it. In
 *   `ensurePermission` it sits *after* the remembered-reject hard deny and
 *   *before* remembered allows. Hook `ask` and high-risk scopes (`ignoreRemembered`)
 *   ignore both temporary grants and remembered decisions; other `forceAsk` calls
 *   (e.g. outside the workspace) cannot be answered by rule-based grants.
 *
 * `beginTurn` / `endTurn` bracket every prompt turn in `SangxiaAgent.prompt`
 * (its `finally`), so records are cleared on normal end, cancel and error alike.
 */

export interface SkillActivation {
  /** Session-unique, monotonically increasing. */
  id: number;
  /** Skill name as registered (`use_skill` name). */
  skill: string;
  turnId: number;
  /** Activation that was innermost when this one was pushed (nested loads). */
  parentId?: number;
}

export interface TemporaryGrant {
  id: number;
  /** Audit label, e.g. `project-init` or `skill:<name>`. */
  source: string;
  turnId: number;
  /** Set when the grant belongs to a skill activation. */
  activationId?: number;
  /** Permission scope keys (same space as `PermissionScope.lookup`). */
  keys: ReadonlySet<string>;
  /**
   * Claude permission-expression rules (SA-87), e.g. a skill's `allowed-tools`.
   * Unlike `keys`, a rule never answers a `forceAsk` scope (outside the
   * workspace, high-risk command, internal URL): those always prompt.
   */
  rules: readonly PermissionRule[];
}

/** Start a new prompt turn; returns its id. Clears leftovers defensively. */
export function beginTurn(session: Session): number {
  session.turnId += 1;
  session.skillActivations = [];
  session.temporaryGrants = [];
  return session.turnId;
}

/** End a prompt turn: drop every activation and grant it created. */
export function endTurn(session: Session, turnId: number): void {
  session.skillActivations = session.skillActivations.filter((a) => a.turnId !== turnId);
  session.temporaryGrants = session.temporaryGrants.filter((g) => g.turnId !== turnId);
}

export function pushSkillActivation(session: Session, skill: string): SkillActivation {
  const parent = session.skillActivations.at(-1);
  const activation: SkillActivation = {
    id: ++session.grantSeq,
    skill,
    turnId: session.turnId,
    ...(parent && parent.turnId === session.turnId ? { parentId: parent.id } : {}),
  };
  session.skillActivations.push(activation);
  return activation;
}

/** Innermost active skill in the current turn, if any. */
export function currentSkillActivation(session: Session): SkillActivation | undefined {
  const top = session.skillActivations.at(-1);
  return top && top.turnId === session.turnId ? top : undefined;
}

/**
 * Push a temporary grant for the current turn. Returns a `release` function
 * for callers that need it gone before the turn ends (idempotent).
 */
export function pushTemporaryGrant(
  session: Session,
  grant: { source: string; keys?: Iterable<string>; rules?: readonly PermissionRule[]; activationId?: number },
): { grant: TemporaryGrant; release: () => void } {
  const record: TemporaryGrant = {
    id: ++session.grantSeq,
    source: grant.source,
    turnId: session.turnId,
    keys: new Set(grant.keys ?? []),
    rules: grant.rules ?? [],
    ...(grant.activationId !== undefined ? { activationId: grant.activationId } : {}),
  };
  session.temporaryGrants.push(record);
  return {
    grant: record,
    release: () => {
      session.temporaryGrants = session.temporaryGrants.filter((g) => g !== record);
    },
  };
}

/**
 * Most recent temporary grant (current turn) covering the call: by scope key,
 * or — when `call` is given and the scope is not `forceAsk` — by rule.
 */
export function temporaryGrantFor(
  session: Session,
  scope: PermissionScope,
  call?: RuleCall,
): { grant: TemporaryGrant; rule?: PermissionRule } | undefined {
  for (let i = session.temporaryGrants.length - 1; i >= 0; i--) {
    const grant = session.temporaryGrants[i]!;
    if (grant.turnId !== session.turnId) continue;
    if (scope.lookup.some((key) => grant.keys.has(key))) return { grant };
    if (call && scope.forceAsk === undefined && grant.rules.length > 0) {
      const rule = firstMatchingRule(grant.rules, call);
      if (rule) return { grant, rule };
    }
  }
  return undefined;
}
