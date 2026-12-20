'use strict'

const { compose, DEFAULT_RELATION, DEFAULT_RUN } = require('./compose')
const { MER_AUTH_ERR_INVALID_POLICY } = require('./errors')
const { kComposedPolicy } = require('./symbols')
const { validateComposedPolicyOpts } = require('./validation')

/** The directive name used when none is provided. */
const DEFAULT_AUTH_DIRECTIVE = 'auth'

/** The body of the generated `<Name>Check` input type when none is provided. */
const DEFAULT_CHECK_INPUT = 'requires: [String!]!'

const argumentValue = (directiveAST, name) =>
  directiveAST.arguments?.find(argument => argument.name.value === name)?.value

// The value nodes of the `checks` argument. GraphQL coerces a single value where a
// list is expected, so `checks: { ... }` is a list of one check and is read as such.
// An argument that is absent or null is no checks at all, which denies.
const checkNodes = valueNode => {
  if (valueNode === undefined || valueNode.kind === 'NullValue') {
    return []
  }
  return valueNode.kind === 'ListValue' ? valueNode.values : [valueNode]
}

// The relation a policy carries, or `undefined` when the policy spells it in a way
// this plugin does not define. An absent or null relation is not read here: both
// get `defaultRelation`. The SDL rules for directive arguments do not narrow
// an enum literal to the values of the generated enum, and an external policy value
// is plain JavaScript, so both are checked here rather than trusted.
const directiveRelation = valueNode => {
  if (valueNode.kind !== 'EnumValue') {
    return undefined
  }
  if (valueNode.value === 'OR') {
    return 'or'
  }
  return valueNode.value === 'AND' ? 'and' : undefined
}

const externalRelation = relation =>
  relation === 'and' || relation === 'or' ? relation : undefined

// A policy that spells its relation in a way this plugin does not define is an
// authoring mistake, reported as such instead of silently falling back — the way
// `@fastify/auth` rejects a relation that is neither 'or' nor 'and'.
const INVALID_DIRECTIVE_RELATION = 'relation must be either AND or OR'
const INVALID_EXTERNAL_RELATION = "relation must be either 'and' or 'or'"
const INVALID_EXTERNAL_CHECKS = 'checks must be an array'

// `parseCheck` and `validate` are synchronous: their results are cached with the
// policy, and nothing awaits them. A promise from either would otherwise pass for a
// check (`parseCheck`) or skip the validation it was meant to perform (`validate`),
// and its rejection would go unhandled and take the process down. A promise is
// therefore an invalid policy, and its own outcome is silenced.
const isThenable = value => typeof value?.then === 'function'

const synchronously = (fn, name) => value => {
  const result = fn(value)
  if (isThenable(result)) {
    Promise.resolve(result).catch(() => {})
    throw new Error(`${name} must be synchronous, it returned a promise`)
  }
  return result
}

// A policy that cannot be evaluated — a check `parseCheck`/`validate` rejected, a
// `prepare` failure, a relation this plugin does not define — denies with the
// reason it was rejected with. A reason that is not an `Error` must never reach the
// resolver wrapper as-is, where a truthy non-Error reads as "granted", so it is
// coerced into a coded error naming the field.
const asPolicyError = (reason, fieldName) => reason instanceof Error
  ? reason
  : new MER_AUTH_ERR_INVALID_POLICY(fieldName, String(reason))

// Denial defaults to `false` so the plugin raises its own
// MER_AUTH_ERR_FAILED_POLICY_CHECK, naming the field; `onDeny` overrides it with its
// own error. What `onDeny` returns is application code and is checked, because the
// resolver wrapper reads a truthy non-Error as a grant — a denial must never become
// one by way of the hook meant to shape it.
const deny = async (onDeny, context, info) => {
  if (typeof onDeny !== 'function') {
    return false
  }
  const error = await onDeny(context, info)
  return error instanceof Error
    ? error
    : new MER_AUTH_ERR_INVALID_POLICY(info.fieldName, 'onDeny must return an Error')
}

// `prepare` derives its value from the context alone, so within a query it runs once
// per request context rather than once per protected field: a list of 100 rows with
// 3 protected fields each would otherwise call it 300 times. The promise is cached,
// so fields resolved concurrently share the one call, and a failure is every field's
// error. The cache belongs to one composed policy and holds the context weakly, so an
// entry goes away with its request.
//
// Only a query is cached. A subscription keeps one context for every event it
// delivers, for as long as it lives, and the root fields of a mutation run one after
// the other and can change what the caller may do: caching there would keep
// granting what the application has since revoked. For those, `prepare` runs for
// every protected field, as `applyPolicy` would.
const prepareOnce = (prepare, prepared) => (context, info) => {
  if (info?.operation?.operation !== 'query') {
    return prepare(context)
  }
  let value = prepared.get(context)
  if (value === undefined) {
    value = (async () => prepare(context))()
    prepared.set(context, value)
  }
  return value
}

// The evaluation path both modes share: a rejected policy denies with the reason it
// was rejected for, an empty check list denies, `prepare` runs once per request, and
// the per-check verdicts are combined by the field's relation.
const evaluatePolicy = async (resolved, opts, context, info) => {
  if ('invalid' in resolved) {
    return asPolicyError(resolved.invalid, info.fieldName)
  }

  const { checks, relation } = resolved
  if (checks.length === 0) {
    return deny(opts.onDeny, context, info)
  }

  let prepared
  try {
    prepared = opts.prepare === undefined ? context : await opts.prepare(context, info)
  } catch (error) {
    return asPolicyError(error, info.fieldName)
  }

  // A check that throws, or returns an `Error` as `applyPolicy` does to deny, is a
  // check that did not pass, the way a `@fastify/auth` verifier that calls
  // `done(err)` is: its error is reported only if the composition ends up denying,
  // so one failing check cannot deny a field that another check grants under OR.
  // Only `true` passes: any other value, truthy or not, is a check that did not.
  let checkError
  const predicates = checks.map(check => async value => {
    let result
    try {
      result = await opts.evaluate(check, value)
    } catch (error) {
      checkError ??= error
      return false
    }
    if (result instanceof Error) {
      checkError ??= result
      return false
    }
    return result === true
  })

  if (await compose(predicates, relation, opts.run)(prepared)) {
    return true
  }
  return checkError !== undefined
    ? asPolicyError(checkError, info.fieldName)
    : deny(opts.onDeny, context, info)
}

/**
 * Build the SDL defining a composed auth directive: the `<Name>Relation` enum,
 * the `<Name>Check` input, and the `@<name>(checks, relation)` directive itself.
 *
 * The directive is `repeatable`, so repeating it on a field ANDs the composed
 * policies — each occurrence is enforced independently by the plugin.
 */
function composeDirectiveSdl (authDirective = DEFAULT_AUTH_DIRECTIVE, checkInput = DEFAULT_CHECK_INPUT) {
  const prefix = authDirective.charAt(0).toUpperCase() + authDirective.slice(1)
  return `
  enum ${prefix}Relation {
    AND
    OR
  }

  input ${prefix}Check {
    ${checkInput}
  }

  directive @${authDirective}(
    checks: [${prefix}Check!]!
    relation: ${prefix}Relation
  ) repeatable on OBJECT | FIELD_DEFINITION
`
}

/**
 * Compose the checks of a `@<name>(checks: [...], relation: AND | OR)` directive
 * into an `applyPolicy` for `directive` mode, alongside the `sdl` that defines
 * the directive and the `authDirective` name to register the plugin with.
 *
 * The plugin ships no checks: `parseCheck` reads one check out of the directive
 * AST and `evaluate` judges it, both supplied by the application.
 */
function composeDirectivePolicy (opts) {
  validateComposedPolicyOpts(opts, 'directive')

  const {
    evaluate,
    prepare,
    parseCheck,
    onDeny,
    defaultRelation = DEFAULT_RELATION,
    run = DEFAULT_RUN,
    authDirective = DEFAULT_AUTH_DIRECTIVE,
    checkInput = DEFAULT_CHECK_INPUT
  } = opts
  const parse = synchronously(parseCheck, 'parseCheck')
  const prepareContext = typeof prepare === 'function' ? prepareOnce(prepare, new WeakMap()) : undefined

  // The AST of a directive is stable for the lifetime of the schema, so each
  // field's checks are parsed once rather than on every request.
  const resolvedPolicies = new WeakMap()

  async function applyPolicy (authDirectiveAST, parent, args, context, info) {
    let resolved = resolvedPolicies.get(authDirectiveAST)
    if (resolved === undefined) {
      try {
        const checksNode = argumentValue(authDirectiveAST, 'checks')
        const relationNode = argumentValue(authDirectiveAST, 'relation')
        const relation = relationNode === undefined || relationNode.kind === 'NullValue'
          ? defaultRelation
          : directiveRelation(relationNode)
        resolved = relation === undefined
          ? { invalid: INVALID_DIRECTIVE_RELATION }
          : {
              checks: checkNodes(checksNode).map(node => parse(node)),
              relation
            }
      } catch (error) {
        resolved = { invalid: error }
      }
      resolvedPolicies.set(authDirectiveAST, resolved)
    }

    return evaluatePolicy(resolved, { evaluate, prepare: prepareContext, onDeny, run }, context, info)
  }

  // Lets the plugin check, when it registers, that it looks for the directive this
  // policy was composed for: under any other name no field would be protected.
  applyPolicy[kComposedPolicy] = { mode: 'directive', authDirective }

  return {
    applyPolicy,
    sdl: composeDirectiveSdl(authDirective, checkInput),
    authDirective
  }
}

/**
 * Compose the checks of an `{ checks: [...], relation: 'and' | 'or' }` policy
 * value into an `applyPolicy` for `external` mode. No SDL is involved: the
 * application maps the policy values onto types and fields itself.
 */
function composeExternalPolicy (opts) {
  validateComposedPolicyOpts(opts, 'external')

  const {
    evaluate,
    prepare,
    validate,
    onDeny,
    defaultRelation = DEFAULT_RELATION,
    run = DEFAULT_RUN
  } = opts
  const validateCheck = typeof validate === 'function' ? synchronously(validate, 'validate') : undefined
  const prepareContext = typeof prepare === 'function' ? prepareOnce(prepare, new WeakMap()) : undefined

  const resolvedPolicies = new WeakMap()

  async function applyPolicy (policy, parent, args, context, info) {
    const memoKey = typeof policy === 'object' && policy !== null ? policy : undefined
    let resolved = memoKey !== undefined ? resolvedPolicies.get(memoKey) : undefined
    if (resolved === undefined) {
      try {
        // A mapped value without `checks` — a `__typePolicy` of another shape, for
        // instance — denies as an empty policy. A `checks` that is there but is not
        // a list is an authoring mistake, reported as such rather than read as no
        // checks.
        const checks = policy?.checks ?? []
        const relation = policy?.relation == null ? defaultRelation : externalRelation(policy.relation)
        if (!Array.isArray(checks)) {
          resolved = { invalid: INVALID_EXTERNAL_CHECKS }
        } else if (relation === undefined) {
          resolved = { invalid: INVALID_EXTERNAL_RELATION }
        } else {
          // The policy value is read once, when a request first needs it: the checks
          // are copied, so the list that was validated is the list that is evaluated,
          // even if the application changes its policy object afterwards.
          const snapshot = [...checks]
          if (validateCheck !== undefined) {
            snapshot.forEach(item => validateCheck(item))
          }
          resolved = { checks: snapshot, relation }
        }
      } catch (error) {
        resolved = { invalid: error }
      }
      if (memoKey !== undefined) {
        resolvedPolicies.set(memoKey, resolved)
      }
    }

    return evaluatePolicy(resolved, { evaluate, prepare: prepareContext, onDeny, run }, context, info)
  }

  applyPolicy[kComposedPolicy] = { mode: 'external' }

  return { applyPolicy }
}

module.exports = {
  composeDirectivePolicy,
  composeExternalPolicy,
  composeDirectiveSdl,
  DEFAULT_AUTH_DIRECTIVE,
  DEFAULT_CHECK_INPUT
}
