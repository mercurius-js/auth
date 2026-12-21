'use strict'

const { compose, DEFAULT_RELATION, DEFAULT_RUN } = require('./compose')
const { MER_AUTH_ERR_INVALID_OPTS, MER_AUTH_ERR_INVALID_POLICY } = require('./errors')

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
const INVALID_EMPTY_POLICIES = 'a list of policies must not be empty'

// `parseCheck` and `validate` run while the plugin resolves the policies, and nothing
// awaits them. A promise from either would pass for a check (`parseCheck`) or skip
// the validation it was meant to perform (`validate`), and its rejection would go
// unhandled and take the process down. A promise is therefore an invalid policy,
// and its own outcome is silenced.
//
// A hook may also reject the way `applyPolicy` denies, by returning an `Error`, and
// `validate` by returning `false`: neither is ignored.
const synchronously = (fn, name) => value => {
  const result = fn(value)
  if (typeof result?.then === 'function') {
    Promise.resolve(result).catch(() => {})
    throw new Error(`${name} must be synchronous, it returned a promise`)
  }
  if (result instanceof Error) {
    throw result
  }
  return result
}

const rejectFalse = validate => check => {
  if (validate(check) === false) {
    throw new Error('validate rejected the check')
  }
}

// One directive occurrence, resolved into its checks and relation.
const resolveDirective = (parseCheck, defaultRelation) => directiveAST => {
  const relationNode = argumentValue(directiveAST, 'relation')
  const relation = relationNode === undefined || relationNode.kind === 'NullValue'
    ? defaultRelation
    : directiveRelation(relationNode)
  if (relation === undefined) {
    return { invalid: INVALID_DIRECTIVE_RELATION }
  }
  return {
    checks: checkNodes(argumentValue(directiveAST, 'checks')).map(node => parseCheck(node)),
    relation
  }
}

// One external policy value, resolved into its checks and relation. A value without
// `checks` — a `__typePolicy` of another shape, for instance — is no checks, which
// denies. A `checks` that is there but is not a list is an authoring mistake. The
// checks are copied, so the list that was validated is the list that is evaluated,
// even if the application changes its policy object afterwards.
const resolveExternal = (validateCheck, defaultRelation) => policy => {
  const checks = policy?.checks ?? []
  const relation = policy?.relation == null ? defaultRelation : externalRelation(policy.relation)
  if (!Array.isArray(checks)) {
    return { invalid: INVALID_EXTERNAL_CHECKS }
  }
  if (relation === undefined) {
    return { invalid: INVALID_EXTERNAL_RELATION }
  }
  const snapshot = [...checks]
  snapshot.forEach(check => validateCheck(check))
  return { checks: snapshot, relation }
}

const reasonOf = invalid => invalid instanceof Error ? invalid.message : String(invalid)

// A policy that cannot be evaluated denies with the reason it was rejected with. A
// reason that is not an `Error` must never reach the resolver wrapper as-is, where a
// truthy non-Error reads as "granted", so it is coerced into a coded error naming
// the field.
const asPolicyError = (reason, fieldName) => reason instanceof Error
  ? reason
  : new MER_AUTH_ERR_INVALID_POLICY(fieldName, String(reason))

// Denial defaults to `false` so the plugin raises its own
// MER_AUTH_ERR_FAILED_POLICY_CHECK, naming the field; `onDeny` overrides it with its
// own error. What `onDeny` returns is application code and is checked, because the
// resolver wrapper reads a truthy non-Error as a grant — a denial must never become
// one by way of the hook meant to shape it.
const deny = async (hooks, context, info) => {
  if (typeof hooks.onDeny !== 'function') {
    return false
  }
  const error = await hooks.onDeny(context, info)
  return error instanceof Error
    ? error
    : new MER_AUTH_ERR_INVALID_POLICY(info.fieldName, 'onDeny must return an Error')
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
 * The composed policy of a plugin registration, built from its `composedPolicy`
 * option and its own `mode` and `authDirective`, so the policy and the plugin can
 * never disagree on either.
 *
 * - `resolvePolicy` turns the plugin's policy map — the directive occurrences read
 *   from the schema, or the external policy values — into resolved policies, each
 *   parsed and validated once. When the plugin registers it is strict: the schema
 *   must define the directive, and a policy that cannot be resolved is an error, so
 *   an authoring mistake stops the application before it serves a request. When a
 *   gateway replaces its schema, such a policy instead denies its field.
 * - `applyPolicy` evaluates a resolved policy for a field, the way the
 *   `applyPolicy` option of the plugin evaluates a policy of its own.
 */
function createComposedPolicy ({ mode, authDirective, composedPolicy: hooks }) {
  // The hooks are called on the `composedPolicy` object, so one written as a class
  // instance keeps its `this`.
  const { defaultRelation = DEFAULT_RELATION, run = DEFAULT_RUN } = hooks
  const external = mode === 'external'
  const resolve = external
    ? resolveExternal(
      typeof hooks.validate === 'function'
        ? rejectFalse(synchronously(check => hooks.validate(check), 'validate'))
        : () => {},
      defaultRelation
    )
    : resolveDirective(synchronously(node => hooks.parseCheck(node), 'parseCheck'), defaultRelation)

  const resolveValue = value => {
    try {
      return resolve(value)
    } catch (error) {
      return { invalid: error }
    }
  }

  // A policy that cannot be resolved stops the registration, naming it. After a
  // gateway replaced its schema the plugin cannot refuse, so the policy denies its
  // field instead: the reason is logged, and the client is only told the policy is
  // invalid, since the reason can hold application details.
  const settle = (resolved, coordinate, { strict, log }) => {
    if (!('invalid' in resolved)) {
      return resolved
    }
    const reason = reasonOf(resolved.invalid)
    if (strict) {
      throw new MER_AUTH_ERR_INVALID_POLICY(coordinate, reason)
    }
    log?.error({ policy: coordinate, reason }, 'mercurius-auth: invalid auth policy, the field is denied')
    return { invalid: 'the policy is invalid' }
  }

  // `requireDirective` checks that the schema defines the directive the plugin looks
  // for. A gateway's schema can lack it while a service that defines it is down, and
  // the plugin resolves the policies again once the gateway replaces its schema.
  // When it is not required, its absence is still logged when the plugin registers.
  function resolvePolicy (schema, policy, { strict, requireDirective = strict, log }) {
    if (strict && !external && schema.getDirective(authDirective)?.args.some(arg => arg.name === 'checks') !== true) {
      const message = `the schema must define the @${authDirective} directive with a checks argument: add composeDirectiveSdl('${authDirective}') to it.`
      if (requireDirective) {
        throw new MER_AUTH_ERR_INVALID_OPTS(message)
      }
      log?.warn(`mercurius-auth: ${message}`)
    }

    const resolved = {}
    for (const [typeName, typePolicy] of Object.entries(policy)) {
      resolved[typeName] = {}
      for (const [fieldName, fieldPolicy] of Object.entries(typePolicy)) {
        const coordinate = fieldName === '__typePolicy' ? typeName : `${typeName}.${fieldName}`
        const values = Array.isArray(fieldPolicy) ? fieldPolicy : [fieldPolicy]
        // The plugin wraps a field once per policy value, so an empty list would
        // protect nothing: it is an authoring mistake, like a `checks` that is not
        // a list.
        resolved[typeName][fieldName] = values.length === 0
          ? [settle({ invalid: INVALID_EMPTY_POLICIES }, coordinate, { strict, log })]
          : values.map(value => settle(resolveValue(value), coordinate, { strict, log }))
      }
    }
    return resolved
  }

  async function applyPolicy (resolved, parent, args, context, info) {
    if ('invalid' in resolved) {
      return asPolicyError(resolved.invalid, info.fieldName)
    }
    if (resolved.checks.length === 0) {
      return deny(hooks, context, info)
    }

    // A check that throws, or returns an `Error` as `applyPolicy` does to deny, is a
    // check that did not pass, the way a `@fastify/auth` verifier that calls
    // `done(err)` is: its error is reported only if the composition ends up denying,
    // so one failing check cannot deny a field that another check grants under OR.
    // Only `true` passes: any other value, truthy or not, is a check that did not.
    let checkError
    const predicates = resolved.checks.map(check => async () => {
      let result
      try {
        result = await hooks.evaluate(check, parent, args, context, info)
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

    if (await compose(predicates, resolved.relation, run)()) {
      return true
    }
    return checkError !== undefined
      ? asPolicyError(checkError, info.fieldName)
      : deny(hooks, context, info)
  }

  return { resolvePolicy, applyPolicy }
}

module.exports = {
  createComposedPolicy,
  composeDirectiveSdl,
  DEFAULT_AUTH_DIRECTIVE,
  DEFAULT_CHECK_INPUT
}
