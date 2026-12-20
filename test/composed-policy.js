'use strict'

const { test } = require('node:test')
const Fastify = require('fastify')
const mercurius = require('mercurius')
const { parse } = require('graphql')
const mercuriusAuth = require('..')
const { composeDirectivePolicy, composeExternalPolicy, composeDirectiveSdl } = require('..')
const { MER_AUTH_ERR_INVALID_OPTS } = require('../lib/errors')

// A self-contained check for these tests: a required `scope`, judged against the
// scopes the caller holds (sent as a comma separated `x-scopes` header). This
// stands in for any application check, which the plugin knows nothing about.
const heldScopes = context => {
  const scopes = context.reply.request.headers['x-scopes']
  return typeof scopes === 'string' ? scopes.split(',').filter(Boolean) : []
}

const parseScopeCheck = node => {
  if (node.kind !== 'ObjectValue') {
    throw new Error('each check must be an object')
  }
  const scope = node.fields.find(field => field.name.value === 'scope')
  if (scope?.value.kind !== 'StringValue' || scope.value.value === '') {
    throw new Error('each check requires a non-empty scope')
  }
  return { scope: scope.value.value }
}

const evaluateScopeCheck = (check, scopes) => scopes.includes(check.scope)

const scopeCheckOptions = {
  checkInput: 'scope: String!',
  parseCheck: parseScopeCheck,
  prepare: heldScopes,
  evaluate: evaluateScopeCheck
}

const query = (app, selection, scopes) => app.inject({
  method: 'POST',
  url: '/graphql',
  headers: {
    'content-type': 'application/json',
    ...(typeof scopes === 'string' ? { 'x-scopes': scopes } : {})
  },
  body: JSON.stringify({ query: `query { ${selection} }` })
}).then(response => JSON.parse(response.body))

const buildDirectiveApp = async (t, opts) => {
  const app = Fastify()
  t.after(() => app.close())

  const { applyPolicy, sdl, authDirective } = composeDirectivePolicy({ ...scopeCheckOptions, ...opts })

  app.register(mercurius, {
    schema: `
    ${sdl}

    type Query {
      anyScope: Boolean @auth(checks: [{ scope: "a" }, { scope: "b" }], relation: OR)
      everyScope: Boolean @auth(checks: [{ scope: "a" }, { scope: "b" }], relation: AND)
      unqualified: Boolean @auth(checks: [{ scope: "a" }, { scope: "b" }])
      repeated: Boolean @auth(checks: [{ scope: "a" }]) @auth(checks: [{ scope: "b" }])
      noChecks: Boolean @auth(checks: [])
      singleCheck: Boolean @auth(checks: { scope: "a" })
      nullRelation: Boolean @auth(checks: [{ scope: "a" }, { scope: "b" }], relation: null)
      malformed: Boolean @auth(checks: [{ scope: "" }])
      unprotected: Boolean
    }
`,
    resolvers: {
      Query: {
        anyScope: async () => true,
        everyScope: async () => true,
        unqualified: async () => true,
        repeated: async () => true,
        noChecks: async () => true,
        singleCheck: async () => true,
        nullRelation: async () => true,
        malformed: async () => true,
        unprotected: async () => true
      }
    }
  })
  app.register(mercuriusAuth, { mode: 'directive', authDirective, applyPolicy })

  await app.ready()
  return app
}

const buildExternalApp = async (t, policy, opts) => {
  const app = Fastify()
  t.after(() => app.close())

  const { applyPolicy } = composeExternalPolicy({
    prepare: heldScopes,
    evaluate: evaluateScopeCheck,
    ...opts
  })

  app.register(mercurius, {
    schema: `
    type Query {
      anyScope: Boolean
      everyScope: Boolean
    }
`,
    resolvers: {
      Query: {
        anyScope: async () => true,
        everyScope: async () => true
      }
    }
  })
  app.register(mercuriusAuth, { mode: 'external', applyPolicy, policy })

  await app.ready()
  return app
}

test('composed directive policy - OR grants when any check passes and denies when none do', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(app, 'anyScope', 'b,c'), {
    data: { anyScope: true }
  })
  t.assert.deepStrictEqual((await query(app, 'anyScope', 'c')).errors[0].message, 'Failed auth policy check on anyScope')
})

test('composed directive policy - AND grants only when every check passes', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(app, 'everyScope', 'a,b'), {
    data: { everyScope: true }
  })
  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a')).errors[0].message, 'Failed auth policy check on everyScope')
})

test('composed directive policy - an omitted relation defaults to OR', async (t) => {
  t.plan(1)

  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(app, 'unqualified', 'a'), {
    data: { unqualified: true }
  })
})

test('composed directive policy - defaultRelation applies to a field with no relation', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, { defaultRelation: 'and' })

  t.assert.deepStrictEqual((await query(app, 'unqualified', 'a')).errors[0].message, 'Failed auth policy check on unqualified')
  t.assert.deepStrictEqual(await query(app, 'unqualified', 'a,b'), {
    data: { unqualified: true }
  })
})

test('composed directive policy - repeating the directive ANDs the composed policies', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(app, 'repeated', 'a,b'), {
    data: { repeated: true }
  })
  t.assert.deepStrictEqual((await query(app, 'repeated', 'a')).errors[0].message, 'Failed auth policy check on repeated')
})

test('composed directive policy - an empty checks list denies', async (t) => {
  t.plan(1)

  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual((await query(app, 'noChecks', 'a,b')).errors[0].message, 'Failed auth policy check on noChecks')
})

test('composed directive policy - a check parseCheck rejects becomes the field error', async (t) => {
  t.plan(1)

  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual((await query(app, 'malformed', 'a')).errors[0].message, 'each check requires a non-empty scope')
})

test('composed directive policy - an evaluate that returns an Error denies with that error', async (t) => {
  t.plan(3)

  const app = await buildDirectiveApp(t, {
    evaluate: (check, scopes) => scopes.includes(check.scope) ? true : new Error('forbidden')
  })

  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
  const denied = await query(app, 'anyScope', 'c')
  t.assert.strictEqual(denied.data.anyScope, null)
  t.assert.strictEqual(denied.errors[0].message, 'forbidden')
})

test('composed directive policy - an evaluate that returns a truthy value other than true denies', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, {
    evaluate: (check, scopes) => scopes.includes(check.scope) ? true : 'yes'
  })

  t.assert.deepStrictEqual(await query(app, 'everyScope', 'a,b'), { data: { everyScope: true } })
  t.assert.strictEqual((await query(app, 'everyScope', 'a')).errors[0].message, 'Failed auth policy check on everyScope')
})

test('composed directive policy - onDeny replaces the default denial error', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, {
    onDeny: (context, info) => new Error(`custom auth error on ${info.fieldName}`)
  })

  t.assert.deepStrictEqual((await query(app, 'anyScope', 'c')).errors[0].message, 'custom auth error on anyScope')
  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), {
    data: { anyScope: true }
  })
})

test('composed directive policy - a prepare failure is the field error, not a denial', async (t) => {
  t.plan(1)

  const app = await buildDirectiveApp(t, {
    prepare: () => { throw new Error('identity unavailable') },
    onDeny: () => new Error('unauthorized')
  })

  t.assert.deepStrictEqual((await query(app, 'anyScope', 'a')).errors[0].message, 'identity unavailable')
})

test('composed directive policy - the checks of a field are parsed once', async (t) => {
  t.plan(3)

  let parsed = 0
  const app = await buildDirectiveApp(t, {
    parseCheck: node => {
      parsed += 1
      return parseScopeCheck(node)
    }
  })

  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
  t.assert.strictEqual(parsed, 2)
})

test('composed directive policy - protects a type', async (t) => {
  t.plan(2)

  const app = Fastify()
  t.after(() => app.close())

  const { applyPolicy, sdl, authDirective } = composeDirectivePolicy(scopeCheckOptions)

  app.register(mercurius, {
    schema: `
    ${sdl}

    type Message @auth(checks: [{ scope: "a" }]) {
      title: String
    }

    type Query {
      message: Message
    }
`,
    resolvers: {
      Query: {
        message: async () => ({ title: 'one' })
      }
    }
  })
  app.register(mercuriusAuth, { mode: 'directive', authDirective, applyPolicy })

  await app.ready()

  t.assert.deepStrictEqual(await query(app, 'message { title }', 'a'), {
    data: { message: { title: 'one' } }
  })
  t.assert.deepStrictEqual((await query(app, 'message { title }', 'b')).errors[0].message, 'Failed auth policy check on title')
})

test('composed external policy - composes AND/OR over the policy values', async (t) => {
  t.plan(4)

  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [{ scope: 'a' }, { scope: 'b' }], relation: 'or' },
      everyScope: { checks: [{ scope: 'a' }, { scope: 'b' }], relation: 'and' }
    }
  })

  t.assert.deepStrictEqual(await query(app, 'anyScope', 'b'), { data: { anyScope: true } })
  t.assert.deepStrictEqual((await query(app, 'anyScope', 'c')).errors[0].message, 'Failed auth policy check on anyScope')
  t.assert.deepStrictEqual(await query(app, 'everyScope', 'a,b'), { data: { everyScope: true } })
  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a')).errors[0].message, 'Failed auth policy check on everyScope')
})

test('composed external policy - rejects a relation it does not define', async (t) => {
  t.plan(2)

  const app = await buildExternalApp(t, {
    Query: {
      // The enum spelling of the directive, which is not what a policy value uses.
      anyScope: { checks: [{ scope: 'a' }], relation: 'OR' },
      everyScope: { checks: [{ scope: 'a' }, { scope: 'b' }], relation: 'ALL' }
    }
  })

  t.assert.deepStrictEqual((await query(app, 'anyScope', 'a')).errors[0].message, "Invalid auth policy on anyScope: relation must be either 'and' or 'or'")
  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a,b')).errors[0].message, "Invalid auth policy on everyScope: relation must be either 'and' or 'or'")
})

test('composed external policy - defaultRelation applies to a policy with no relation', async (t) => {
  t.plan(2)

  const app = await buildExternalApp(t, {
    Query: {
      everyScope: { checks: [{ scope: 'a' }, { scope: 'b' }] }
    }
  }, { defaultRelation: 'and' })

  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a')).errors[0].message, 'Failed auth policy check on everyScope')
  t.assert.deepStrictEqual(await query(app, 'everyScope', 'a,b'), { data: { everyScope: true } })
})

test('composed external policy - a policy value without checks denies', async (t) => {
  t.plan(2)

  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [] },
      everyScope: 'user'
    }
  })

  t.assert.deepStrictEqual((await query(app, 'anyScope', 'a')).errors[0].message, 'Failed auth policy check on anyScope')
  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a')).errors[0].message, 'Failed auth policy check on everyScope')
})

test('composed external policy - a check validate rejects becomes the field error', async (t) => {
  t.plan(1)

  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [{ scope: '' }] }
    }
  }, {
    validate: check => {
      if (check.scope === '') {
        throw new Error('each check requires a non-empty scope')
      }
    }
  })

  t.assert.deepStrictEqual((await query(app, 'anyScope', 'a')).errors[0].message, 'each check requires a non-empty scope')
})

test('composed external policy - the checks of a policy are validated once', async (t) => {
  t.plan(3)

  let validated = 0
  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [{ scope: 'a' }] }
    }
  }, {
    validate: () => { validated += 1 }
  })

  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
  t.assert.strictEqual(validated, 1)
})

test('composed external policy - without prepare the checks are judged against the context', async (t) => {
  t.plan(2)

  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [{ scope: 'a' }] }
    }
  }, {
    prepare: undefined,
    evaluate: (check, context) => {
      t.assert.strictEqual(typeof context.reply, 'object')
      return evaluateScopeCheck(check, heldScopes(context))
    }
  })

  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
})

test('composed directive policy - a directive without arguments denies', async (t) => {
  t.plan(1)

  const { applyPolicy } = composeDirectivePolicy(scopeCheckOptions)
  const authDirectiveAST = { kind: 'Directive', name: { kind: 'Name', value: 'auth' } }

  t.assert.strictEqual(await applyPolicy(authDirectiveAST, {}, {}, {}, { fieldName: 'add' }), false)
})

test('composed directive policy - rejects a relation it does not define', async (t) => {
  t.plan(2)

  const { applyPolicy } = composeDirectivePolicy({ ...scopeCheckOptions, prepare: () => ['a'] })
  const directiveAST = relation => ({
    kind: 'Directive',
    name: { kind: 'Name', value: 'auth' },
    arguments: [
      {
        kind: 'Argument',
        name: { kind: 'Name', value: 'checks' },
        value: {
          kind: 'ListValue',
          values: [
            { kind: 'ObjectValue', fields: [{ kind: 'ObjectField', name: { kind: 'Name', value: 'scope' }, value: { kind: 'StringValue', value: 'a' } }] },
            { kind: 'ObjectValue', fields: [{ kind: 'ObjectField', name: { kind: 'Name', value: 'scope' }, value: { kind: 'StringValue', value: 'b' } }] }
          ]
        }
      },
      { kind: 'Argument', name: { kind: 'Name', value: 'relation' }, value: relation }
    ]
  })

  // An unknown enum value, and a value that is not an enum at all: a schema that
  // declares the directive by hand can produce either, and neither is composed
  // silently.
  for (const relation of [{ kind: 'EnumValue', value: 'MAYBE' }, { kind: 'StringValue', value: 'or' }]) {
    const result = await applyPolicy(directiveAST(relation), {}, {}, {}, { fieldName: 'add' })
    t.assert.strictEqual(result.message, 'Invalid auth policy on add: relation must be either AND or OR')
  }
})

test('composed directive policy - a parseCheck rejection that is not an Error is a coded policy error', async (t) => {
  t.plan(2)

  const { applyPolicy } = composeDirectivePolicy({
    ...scopeCheckOptions,
    parseCheck: () => { throw 'not an Error' } // eslint-disable-line no-throw-literal
  })
  const authDirectiveAST = {
    kind: 'Directive',
    name: { kind: 'Name', value: 'auth' },
    arguments: [
      {
        kind: 'Argument',
        name: { kind: 'Name', value: 'checks' },
        value: { kind: 'ListValue', values: [{ kind: 'ObjectValue', fields: [] }] }
      }
    ]
  }

  const result = await applyPolicy(authDirectiveAST, {}, {}, {}, { fieldName: 'add' })

  t.assert.strictEqual(result.code, 'MER_AUTH_ERR_INVALID_POLICY')
  t.assert.strictEqual(result.message, 'Invalid auth policy on add: not an Error')
})

test('composed external policy - a prepare failure that is not an Error is a coded policy error', async (t) => {
  t.plan(2)

  const { applyPolicy } = composeExternalPolicy({
    evaluate: evaluateScopeCheck,
    prepare: () => { throw 'not an Error' } // eslint-disable-line no-throw-literal
  })

  const result = await applyPolicy({ checks: [{ scope: 'a' }] }, {}, {}, {}, { fieldName: 'add' })

  t.assert.strictEqual(result.code, 'MER_AUTH_ERR_INVALID_POLICY')
  t.assert.strictEqual(result.message, 'Invalid auth policy on add: not an Error')
})

test('composed directive sdl - names the generated types after the directive', async (t) => {
  t.plan(6)

  const sdl = composeDirectiveSdl()

  t.assert.ok(sdl.includes('enum AuthRelation {'))
  t.assert.ok(sdl.includes('input AuthCheck {'))
  t.assert.ok(sdl.includes('requires: [String!]!'))
  t.assert.ok(sdl.includes('directive @auth('))
  t.assert.ok(sdl.includes('repeatable on OBJECT | FIELD_DEFINITION'))
  t.assert.ok(composeDirectiveSdl('canAccess', 'scope: String!').includes('enum CanAccessRelation {'))
})

test('composed policy options - validates the options', async (t) => {
  const invalid = [
    [composeDirectivePolicy, null, 'opts must be an object.'],
    [composeDirectivePolicy, {}, 'opts.evaluate must be a function.'],
    [composeDirectivePolicy, { evaluate: () => true, prepare: 'nope' }, 'opts.prepare must be a function.'],
    [composeDirectivePolicy, { evaluate: () => true, onDeny: 'nope' }, 'opts.onDeny must be a function.'],
    [composeDirectivePolicy, { evaluate: () => true, defaultRelation: 'OR' }, "opts.defaultRelation must be either 'and' or 'or'."],
    [composeDirectivePolicy, { evaluate: () => true, run: 'some' }, "opts.run must be either 'all' or 'first'."],
    [composeDirectivePolicy, { evaluate: () => true }, 'opts.parseCheck must be a function.'],
    [composeDirectivePolicy, { evaluate: () => true, parseCheck: () => ({}), authDirective: 1 }, 'opts.authDirective must be a string.'],
    [composeDirectivePolicy, { evaluate: () => true, parseCheck: () => ({}), checkInput: 1 }, 'opts.checkInput must be a string.'],
    [composeExternalPolicy, { evaluate: () => true, validate: 'nope' }, 'opts.validate must be a function.']
  ]

  t.plan(invalid.length)

  for (const [composePolicy, opts, message] of invalid) {
    t.assert.throws(() => composePolicy(opts), new MER_AUTH_ERR_INVALID_OPTS(message))
  }
})

test('composed directive policy - a check that throws does not deny what another check grants', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, {
    evaluate: (check, scopes) => {
      if (check.scope === 'a') {
        throw new Error('scope service unavailable')
      }
      return scopes.includes(check.scope)
    }
  })

  // OR: the check that passes decides, and the failing check's error is dropped.
  t.assert.deepStrictEqual(await query(app, 'anyScope', 'b'), { data: { anyScope: true } })
  // AND, and OR with nothing left to grant: the failing check explains the denial.
  t.assert.deepStrictEqual((await query(app, 'anyScope', 'c')).errors[0].message, 'scope service unavailable')
})

test('composed directive policy - a check that throws denies under AND', async (t) => {
  t.plan(1)

  const app = await buildDirectiveApp(t, {
    evaluate: (check, scopes) => {
      if (check.scope === 'b') {
        throw new Error('scope service unavailable')
      }
      return scopes.includes(check.scope)
    }
  })

  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a,b')).errors[0].message, 'scope service unavailable')
})

test('composed directive policy - a check rejection that is not an Error is a coded policy error', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, {
    evaluate: () => { throw 'not an Error' } // eslint-disable-line no-throw-literal
  })

  const { errors } = await query(app, 'anyScope', 'a')

  t.assert.deepStrictEqual(errors[0].message, 'Invalid auth policy on anyScope: not an Error')
  t.assert.deepStrictEqual((await query(app, 'anyScope', 'a')).data, { anyScope: null })
})

test('composed directive policy - stops at the check that decides by default, and run: all runs every check', async (t) => {
  t.plan(4)

  const evaluated = []
  const options = {
    evaluate: (check, scopes) => {
      evaluated.push(check.scope)
      return scopes.includes(check.scope)
    }
  }

  const shortCircuit = await buildDirectiveApp(t, options)

  t.assert.deepStrictEqual(await query(shortCircuit, 'anyScope', 'a,b'), { data: { anyScope: true } })
  t.assert.deepStrictEqual(evaluated.splice(0), ['a'])

  const runAll = await buildDirectiveApp(t, { ...options, run: 'all' })

  t.assert.deepStrictEqual(await query(runAll, 'anyScope', 'a,b'), { data: { anyScope: true } })
  t.assert.deepStrictEqual(evaluated.splice(0).sort(), ['a', 'b'])
})

test('composed external policy - stops at the check that decides by default', async (t) => {
  t.plan(2)

  const evaluated = []
  const app = await buildExternalApp(t, {
    Query: {
      everyScope: { checks: [{ scope: 'a' }, { scope: 'b' }], relation: 'and' }
    }
  }, {
    evaluate: (check, scopes) => {
      evaluated.push(check.scope)
      return scopes.includes(check.scope)
    }
  })

  t.assert.deepStrictEqual((await query(app, 'everyScope', 'b')).errors[0].message, 'Failed auth policy check on everyScope')
  t.assert.deepStrictEqual(evaluated, ['a'])
})

test('composed directive policy - a single check is a list of one', async (t) => {
  t.plan(2)

  // GraphQL coerces a single value where a list is expected, so
  // `checks: { scope: "a" }` is valid SDL for a one check list.
  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(app, 'singleCheck', 'a'), { data: { singleCheck: true } })
  t.assert.deepStrictEqual((await query(app, 'singleCheck', 'b')).errors[0].message, 'Failed auth policy check on singleCheck')
})

test('composed directive policy - a null checks argument denies', async (t) => {
  t.plan(1)

  // A hand written directive can declare `checks` as nullable.
  const { applyPolicy } = composeDirectivePolicy(scopeCheckOptions)
  const authDirectiveAST = {
    kind: 'Directive',
    name: { kind: 'Name', value: 'auth' },
    arguments: [
      { kind: 'Argument', name: { kind: 'Name', value: 'checks' }, value: { kind: 'NullValue' } }
    ]
  }

  t.assert.strictEqual(await applyPolicy(authDirectiveAST, {}, {}, {}, { fieldName: 'add' }), false)
})

test('composed directive policy - parseCheck is called with the check node alone', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, {
    parseCheck: (...args) => {
      t.assert.strictEqual(args.length, 1)
      return parseScopeCheck(args[0])
    }
  })

  t.assert.deepStrictEqual(await query(app, 'singleCheck', 'a'), { data: { singleCheck: true } })
})

test('composed external policy - validate is called with the check alone', async (t) => {
  t.plan(2)

  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [{ scope: 'a' }] }
    }
  }, {
    validate: (...args) => {
      t.assert.strictEqual(args.length, 1)
    }
  })

  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
})

test('composed directive policy - an onDeny that does not return an Error still denies', async (t) => {
  t.plan(2)

  // A denial must never become a grant by way of the hook meant to shape it: the
  // resolver wrapper reads a truthy non-Error as "granted".
  const app = await buildDirectiveApp(t, { onDeny: () => ({ message: 'nope' }) })

  const response = await query(app, 'anyScope', 'c')

  t.assert.deepStrictEqual(response.data, { anyScope: null })
  t.assert.deepStrictEqual(response.errors[0].message, 'Invalid auth policy on anyScope: onDeny must return an Error')
})

test('composed external policy - an onDeny that does not return an Error still denies', async (t) => {
  t.plan(2)

  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [{ scope: 'a' }] }
    }
  }, { onDeny: () => 'nope' })

  const response = await query(app, 'anyScope', 'c')

  t.assert.deepStrictEqual(response.data, { anyScope: null })
  t.assert.deepStrictEqual(response.errors[0].message, 'Invalid auth policy on anyScope: onDeny must return an Error')
})

test('composed directive policy - the default denial replaces the value when schema replacement is enabled', async (t) => {
  t.plan(3)

  const app = Fastify()
  t.after(() => app.close())

  const { applyPolicy, sdl, authDirective } = composeDirectivePolicy(scopeCheckOptions)

  app.register(mercurius, {
    schema: `
    ${sdl}

    type Message {
      title: String
      secret: String @auth(checks: [{ scope: "a" }])
    }

    type Query {
      message: Message
    }
`,
    resolvers: {
      Query: {
        message: async () => ({ title: 'one', secret: 'classified' })
      }
    }
  })
  app.register(mercuriusAuth, {
    mode: 'directive',
    authDirective,
    applyPolicy,
    outputPolicyErrors: { enabled: false, valueOverride: 'redacted' }
  })

  await app.ready()

  // Denying with `false` rather than an error is what lets the plugin replace the
  // value instead of reporting a field error.
  t.assert.deepStrictEqual(await query(app, 'message { title secret }', 'b'), {
    data: { message: { title: 'one', secret: 'redacted' } }
  })
  const granted = await query(app, 'message { title secret }', 'a')
  t.assert.deepStrictEqual(granted, {
    data: { message: { title: 'one', secret: 'classified' } }
  })
  t.assert.strictEqual(granted.errors, undefined)
})

test('composed directive policy - prepare runs once per request', async (t) => {
  t.plan(5)

  let prepared = 0
  const app = await buildDirectiveApp(t, {
    prepare: context => {
      prepared += 1
      return heldScopes(context)
    }
  })

  t.assert.deepStrictEqual(await query(app, 'anyScope everyScope unqualified repeated', 'a,b'), {
    data: { anyScope: true, everyScope: true, unqualified: true, repeated: true }
  })
  t.assert.strictEqual(prepared, 1)

  const response = await query(app, 'anyScope everyScope', 'a')

  t.assert.deepStrictEqual(response.data, { anyScope: true, everyScope: null })
  t.assert.deepStrictEqual(response.errors[0].message, 'Failed auth policy check on everyScope')
  t.assert.strictEqual(prepared, 2)
})

test('composed directive policy - a prepare failure is the error of every field of the request', async (t) => {
  t.plan(3)

  let prepared = 0
  const app = await buildDirectiveApp(t, {
    prepare: () => {
      prepared += 1
      throw new Error('identity unavailable')
    }
  })

  const { errors } = await query(app, 'anyScope everyScope', 'a')

  t.assert.deepStrictEqual(errors[0].message, 'identity unavailable')
  t.assert.deepStrictEqual(errors[1].message, 'identity unavailable')
  t.assert.strictEqual(prepared, 1)
})

test('composed external policy - prepare runs once per request', async (t) => {
  t.plan(2)

  let prepared = 0
  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [{ scope: 'a' }] },
      everyScope: { checks: [{ scope: 'a' }, { scope: 'b' }], relation: 'and' }
    }
  }, {
    prepare: async context => {
      prepared += 1
      return heldScopes(context)
    }
  })

  t.assert.deepStrictEqual(await query(app, 'anyScope everyScope', 'a,b'), {
    data: { anyScope: true, everyScope: true }
  })
  t.assert.strictEqual(prepared, 1)
})

test('composed directive policy - a null relation uses defaultRelation', async (t) => {
  t.plan(3)

  const orApp = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(orApp, 'nullRelation', 'a'), { data: { nullRelation: true } })

  const andApp = await buildDirectiveApp(t, { defaultRelation: 'and' })

  t.assert.deepStrictEqual((await query(andApp, 'nullRelation', 'a')).errors[0].message, 'Failed auth policy check on nullRelation')
  t.assert.deepStrictEqual(await query(andApp, 'nullRelation', 'a,b'), { data: { nullRelation: true } })
})

test('composed external policy - a null relation uses defaultRelation', async (t) => {
  t.plan(2)

  const app = await buildExternalApp(t, {
    Query: {
      everyScope: { checks: [{ scope: 'a' }, { scope: 'b' }], relation: null }
    }
  }, { defaultRelation: 'and' })

  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a')).errors[0].message, 'Failed auth policy check on everyScope')
  t.assert.deepStrictEqual(await query(app, 'everyScope', 'a,b'), { data: { everyScope: true } })
})

test('composed directive policy - an async onDeny is awaited', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, {
    onDeny: async (context, info) => new Error(`custom auth error on ${info.fieldName}`)
  })

  t.assert.deepStrictEqual((await query(app, 'anyScope', 'c')).errors[0].message, 'custom auth error on anyScope')
  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
})

test('composed external policy - an async onDeny that does not resolve to an Error still denies', async (t) => {
  t.plan(2)

  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [{ scope: 'a' }] }
    }
  }, { onDeny: async () => 'nope' })

  const response = await query(app, 'anyScope', 'c')

  t.assert.deepStrictEqual(response.data, { anyScope: null })
  t.assert.deepStrictEqual(response.errors[0].message, 'Invalid auth policy on anyScope: onDeny must return an Error')
})

test('composed external policy - checks that are not a list are an invalid policy', async (t) => {
  t.plan(3)

  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: { scope: 'a' } },
      everyScope: { checks: 'a' }
    }
  })

  const response = await query(app, 'anyScope everyScope', 'a')

  t.assert.deepStrictEqual(response.data, { anyScope: null, everyScope: null })
  t.assert.deepStrictEqual(response.errors[0].message, 'Invalid auth policy on anyScope: checks must be an array')
  t.assert.deepStrictEqual(response.errors[1].message, 'Invalid auth policy on everyScope: checks must be an array')
})

test('composed directive policy - without prepare the checks are judged against the context', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, {
    prepare: undefined,
    evaluate: (check, context) => {
      t.assert.strictEqual(typeof context.reply, 'object')
      return evaluateScopeCheck(check, heldScopes(context))
    }
  })

  t.assert.deepStrictEqual(await query(app, 'singleCheck', 'a'), { data: { singleCheck: true } })
})

// A promise must never pass for a check or skip a validation, and its rejection must
// not go unhandled: nothing awaits `parseCheck` or `validate`.
const noUnhandledRejection = t => {
  const rejections = []
  const onRejection = reason => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))
  return async () => {
    await new Promise(resolve => setImmediate(resolve))
    t.assert.deepStrictEqual(rejections, [])
  }
}

test('composed directive policy - an async parseCheck is an invalid policy', async (t) => {
  t.plan(3)

  const assertNoUnhandledRejection = noUnhandledRejection(t)
  const app = await buildDirectiveApp(t, {
    parseCheck: async node => {
      throw new Error('rejected asynchronously')
    },
    // A check without a scope would pass: a promise must not reach evaluate.
    evaluate: check => check.scope === undefined
  })

  const response = await query(app, 'anyScope', 'a')

  t.assert.deepStrictEqual(response.data, { anyScope: null })
  t.assert.deepStrictEqual(response.errors[0].message, 'parseCheck must be synchronous, it returned a promise')
  await assertNoUnhandledRejection()
})

test('composed external policy - an async validate is an invalid policy', async (t) => {
  t.plan(5)

  const assertNoUnhandledRejection = noUnhandledRejection(t)
  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [{ sope: 'a' }] },
      everyScope: { checks: [{ scope: 'a' }] }
    }
  }, {
    validate: async check => {
      if (check.scope === undefined) {
        throw new Error('each check requires a scope')
      }
    },
    evaluate: (check, scopes) => check.scope === undefined || scopes.includes(check.scope)
  })

  const response = await query(app, 'anyScope everyScope', 'a')

  t.assert.deepStrictEqual(response.data, { anyScope: null, everyScope: null })
  t.assert.strictEqual(response.errors.length, 2)
  t.assert.deepStrictEqual(response.errors[0].message, 'validate must be synchronous, it returned a promise')
  t.assert.deepStrictEqual(response.errors[1].message, 'validate must be synchronous, it returned a promise')
  await assertNoUnhandledRejection()
})

test('composed external policy - the checks are read once, when the policy is first used', async (t) => {
  t.plan(3)

  const anyScope = { checks: [{ scope: 'a' }] }
  const app = await buildExternalApp(t, { Query: { anyScope } }, {
    validate: check => {
      if (typeof check.scope !== 'string') {
        throw new Error('each check requires a scope')
      }
    }
  })

  t.assert.deepStrictEqual(await query(app, 'anyScope', 'b'), {
    data: { anyScope: null },
    errors: [{ message: 'Failed auth policy check on anyScope', locations: [{ line: 1, column: 9 }], path: ['anyScope'] }]
  })

  // A check added afterwards was never validated, and is not evaluated.
  anyScope.checks.push({ scope: 'b' })

  t.assert.deepStrictEqual((await query(app, 'anyScope', 'b')).data, { anyScope: null })
  t.assert.deepStrictEqual((await query(app, 'anyScope', 'a')).data, { anyScope: true })
})

test('composed directive policy - prepare runs for every protected field of a mutation', async (t) => {
  t.plan(2)

  const roles = new Map([['alice', 'admin']])
  let prepared = 0
  const { applyPolicy, sdl, authDirective } = composeDirectivePolicy({
    checkInput: 'role: String!',
    parseCheck: node => ({ role: node.fields.find(field => field.name.value === 'role').value.value }),
    prepare: context => {
      prepared += 1
      return roles.get(context.user)
    },
    evaluate: (check, role) => role === check.role
  })

  const app = Fastify()
  t.after(() => app.close())
  app.register(mercurius, {
    schema: `
    ${sdl}

    type Query {
      ping: Boolean
    }

    type Mutation {
      revokeAdmin: Boolean
      adminAction: Boolean @auth(checks: [{ role: "admin" }])
    }
`,
    resolvers: {
      Query: { ping: () => true },
      Mutation: {
        revokeAdmin: (_, __, context) => roles.delete(context.user),
        adminAction: () => true
      }
    },
    context: () => ({ user: 'alice' })
  })
  app.register(mercuriusAuth, { authDirective, applyPolicy })
  await app.ready()

  const response = await app.inject({
    method: 'POST',
    url: '/graphql',
    body: { query: 'mutation { before: adminAction revokeAdmin after: adminAction }' }
  })

  // The revocation made by the mutation is seen by the next root field.
  t.assert.deepStrictEqual(response.json().data, { before: true, revokeAdmin: true, after: null })
  t.assert.strictEqual(prepared, 2)
})

test('composed policies - prepare runs for every event of a subscription', async (t) => {
  t.plan(4)

  // graphql-js resolves every event of a subscription with the one context the
  // subscription was started with, so a cached `prepare` would outlive a revocation.
  let scopes
  const context = {}
  const info = { fieldName: 'secret', operation: { operation: 'subscription' } }
  const directiveAST = parse('type Query { secret: String @auth(checks: [{ scope: "a" }]) }')
    .definitions[0].fields[0].directives[0]

  const directive = composeDirectivePolicy({ ...scopeCheckOptions, prepare: () => scopes })
  const external = composeExternalPolicy({ evaluate: evaluateScopeCheck, prepare: () => scopes })

  for (const [applyPolicy, policy] of [
    [directive.applyPolicy, directiveAST],
    [external.applyPolicy, { checks: [{ scope: 'a' }] }]
  ]) {
    scopes = ['a']
    t.assert.strictEqual(await applyPolicy(policy, null, {}, context, info), true)
    scopes = []
    t.assert.strictEqual(await applyPolicy(policy, null, {}, context, info), false)
  }
})

test('composed policies - the plugin rejects a composed policy registered for another directive or mode', async (t) => {
  const register = async opts => {
    const app = Fastify()
    t.after(() => app.close())
    app.register(mercurius, { schema: 'type Query { ping: Boolean }' })
    app.register(mercuriusAuth, opts)
    await app.ready()
  }

  const directive = composeDirectivePolicy({ ...scopeCheckOptions, authDirective: 'requires' })
  const external = composeExternalPolicy({ evaluate: evaluateScopeCheck })

  await t.assert.rejects(register({ applyPolicy: directive.applyPolicy, authDirective: 'auth' }), {
    message: "Invalid options: opts.authDirective must be 'requires', the directive opts.applyPolicy was composed for."
  })
  await t.assert.rejects(register({ applyPolicy: directive.applyPolicy, mode: 'external' }), {
    message: 'Invalid options: opts.applyPolicy was composed for directive mode, but opts.mode is external.'
  })
  await t.assert.rejects(register({ applyPolicy: external.applyPolicy, authDirective: 'auth' }), {
    message: 'Invalid options: opts.applyPolicy was composed for external mode, but opts.mode is directive.'
  })
  await register({ applyPolicy: directive.applyPolicy, authDirective: directive.authDirective })
  await register({ applyPolicy: external.applyPolicy, mode: 'external' })
})
