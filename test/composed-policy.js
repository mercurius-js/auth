'use strict'

const { test } = require('node:test')
const Fastify = require('fastify')
const mercurius = require('mercurius')
const { buildSchema } = require('graphql')
const { mercuriusFederationPlugin } = require('@mercuriusjs/federation')
const mercuriusGateway = require('@mercuriusjs/gateway')
const mercuriusAuth = require('..')
const { composeDirectiveSdl } = require('..')
const { createComposedPolicy } = require('../lib/composed-policy')
const { MER_AUTH_ERR_INVALID_OPTS } = require('../lib/errors')

// A self-contained check for these tests: a required `scope`, judged against the
// scopes the caller holds (sent as a comma separated `x-scopes` header, and put on
// `context.auth` by `authContext`). This stands in for any application check, which
// the plugin knows nothing about.
const authContext = context => {
  const scopes = context.reply.request.headers['x-scopes']
  return { scopes: typeof scopes === 'string' ? scopes.split(',').filter(Boolean) : [] }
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

const evaluateScopeCheck = (check, parent, args, context) => context.auth.scopes.includes(check.scope)

const directiveComposedPolicy = {
  parseCheck: parseScopeCheck,
  evaluate: evaluateScopeCheck
}

const sdl = composeDirectiveSdl('auth', 'scope: String!')

const query = (app, selection, scopes) => app.inject({
  method: 'POST',
  url: '/graphql',
  headers: {
    'content-type': 'application/json',
    ...(typeof scopes === 'string' ? { 'x-scopes': scopes } : {})
  },
  body: JSON.stringify({ query: `query { ${selection} }` })
}).then(response => JSON.parse(response.body))

const register = async (t, { schema, resolvers, ...opts }) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, { schema, resolvers })
  app.register(mercuriusAuth, { authContext, ...opts })

  await app.ready()
  return app
}

const directiveSchema = `
  ${sdl}

  type Query {
    anyScope: Boolean @auth(checks: [{ scope: "a" }, { scope: "b" }], relation: OR)
    everyScope: Boolean @auth(checks: [{ scope: "a" }, { scope: "b" }], relation: AND)
    unqualified: Boolean @auth(checks: [{ scope: "a" }, { scope: "b" }])
    repeated: Boolean @auth(checks: [{ scope: "a" }]) @auth(checks: [{ scope: "b" }])
    noChecks: Boolean @auth(checks: [])
    singleCheck: Boolean @auth(checks: { scope: "a" })
    nullRelation: Boolean @auth(checks: [{ scope: "a" }, { scope: "b" }], relation: null)
    unprotected: Boolean
  }
`

const directiveResolvers = {
  Query: {
    anyScope: async () => true,
    everyScope: async () => true,
    unqualified: async () => true,
    repeated: async () => true,
    noChecks: async () => true,
    singleCheck: async () => true,
    nullRelation: async () => true,
    unprotected: async () => true
  }
}

const buildDirectiveApp = (t, composedPolicy, opts) => register(t, {
  schema: directiveSchema,
  resolvers: directiveResolvers,
  authDirective: 'auth',
  composedPolicy: { ...directiveComposedPolicy, ...composedPolicy },
  ...opts
})

const buildExternalApp = (t, policy, composedPolicy) => register(t, {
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
  },
  mode: 'external',
  policy,
  composedPolicy: { evaluate: evaluateScopeCheck, ...composedPolicy }
})

// What the plugin rejects when it registers.
const registerError = (t, opts) => register(t, opts).then(
  () => { throw new Error('the plugin registered') },
  error => error
)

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

const failed = fieldName => `Failed auth policy check on ${fieldName}`

test('composed directive policy - OR grants when any check passes and denies when none do', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(app, 'anyScope', 'b,c'), { data: { anyScope: true } })
  t.assert.deepStrictEqual((await query(app, 'anyScope', 'c')).errors[0].message, failed('anyScope'))
})

test('composed directive policy - AND grants only when every check passes', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(app, 'everyScope', 'a,b'), { data: { everyScope: true } })
  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a')).errors[0].message, failed('everyScope'))
})

test('composed directive policy - an omitted or null relation uses defaultRelation, OR unless set', async (t) => {
  t.plan(6)

  const or = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(or, 'unqualified', 'a'), { data: { unqualified: true } })
  t.assert.deepStrictEqual(await query(or, 'nullRelation', 'a'), { data: { nullRelation: true } })

  const and = await buildDirectiveApp(t, { defaultRelation: 'and' })

  t.assert.deepStrictEqual((await query(and, 'unqualified', 'a')).errors[0].message, failed('unqualified'))
  t.assert.deepStrictEqual((await query(and, 'nullRelation', 'a')).errors[0].message, failed('nullRelation'))
  t.assert.deepStrictEqual(await query(and, 'unqualified', 'a,b'), { data: { unqualified: true } })
  t.assert.deepStrictEqual(await query(and, 'nullRelation', 'a,b'), { data: { nullRelation: true } })
})

test('composed directive policy - repeating the directive ANDs the composed policies', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(app, 'repeated', 'a,b'), { data: { repeated: true } })
  t.assert.deepStrictEqual((await query(app, 'repeated', 'a')).errors[0].message, failed('repeated'))
})

test('composed directive policy - an empty checks list denies', async (t) => {
  t.plan(1)

  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual((await query(app, 'noChecks', 'a,b')).errors[0].message, failed('noChecks'))
})

test('composed directive policy - a single check is a list of one', async (t) => {
  t.plan(2)

  // GraphQL coerces a single value where a list is expected, so
  // `checks: { scope: "a" }` is valid SDL for a one check list.
  const app = await buildDirectiveApp(t)

  t.assert.deepStrictEqual(await query(app, 'singleCheck', 'a'), { data: { singleCheck: true } })
  t.assert.deepStrictEqual((await query(app, 'singleCheck', 'b')).errors[0].message, failed('singleCheck'))
})

test('composed directive policy - an absent or null checks argument denies', async (t) => {
  t.plan(2)

  // A hand written directive can declare `checks` as nullable.
  const app = await register(t, {
    schema: `
      input AuthCheck { scope: String! }
      directive @auth(checks: [AuthCheck]) on FIELD_DEFINITION

      type Query {
        absent: Boolean @auth
        nulled: Boolean @auth(checks: null)
      }
    `,
    resolvers: { Query: { absent: async () => true, nulled: async () => true } },
    authDirective: 'auth',
    composedPolicy: directiveComposedPolicy
  })

  t.assert.deepStrictEqual((await query(app, 'absent', 'a')).errors[0].message, failed('absent'))
  t.assert.deepStrictEqual((await query(app, 'nulled', 'a')).errors[0].message, failed('nulled'))
})

test('composed directive policy - an evaluate that returns an Error denies with that error', async (t) => {
  t.plan(3)

  const app = await buildDirectiveApp(t, {
    evaluate: (check, parent, args, context) => context.auth.scopes.includes(check.scope) ? true : new Error('forbidden')
  })

  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
  const denied = await query(app, 'anyScope', 'c')
  t.assert.strictEqual(denied.data.anyScope, null)
  t.assert.strictEqual(denied.errors[0].message, 'forbidden')
})

test('composed directive policy - an evaluate that returns a truthy value other than true denies', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, {
    evaluate: (check, parent, args, context) => context.auth.scopes.includes(check.scope) ? true : 'yes'
  })

  t.assert.deepStrictEqual(await query(app, 'everyScope', 'a,b'), { data: { everyScope: true } })
  t.assert.strictEqual((await query(app, 'everyScope', 'a')).errors[0].message, failed('everyScope'))
})

test('composed directive policy - evaluate receives the parent, the arguments, the context and the info', async (t) => {
  t.plan(3)

  // A check about the record, not only the caller: the owner of a message reads it.
  const app = await register(t, {
    schema: `
      ${composeDirectiveSdl('auth', 'owner: Boolean, scope: String')}

      type Message {
        title: String
        body: String @auth(checks: [{ owner: true }, { scope: "admin" }], relation: OR)
      }

      type Query {
        message(id: ID!): Message
      }
    `,
    resolvers: {
      Query: {
        message: async (_, { id }) => ({ id, owner: 'alice', title: 'hello', body: 'secret' })
      }
    },
    authContext: context => ({ user: context.reply.request.headers['x-user'], scopes: [] }),
    authDirective: 'auth',
    composedPolicy: {
      parseCheck: node => Object.fromEntries(node.fields.map(field => [field.name.value, field.value.value])),
      evaluate: (check, parent, args, context, info) => {
        if (check.owner === true) {
          return info.fieldName === 'body' && parent.owner === context.auth.user
        }
        return context.auth.scopes.includes(check.scope)
      }
    }
  })

  const read = user => app.inject({
    method: 'POST',
    url: '/graphql',
    headers: { 'content-type': 'application/json', 'x-user': user },
    body: JSON.stringify({ query: '{ message(id: "1") { title body } }' })
  }).then(response => JSON.parse(response.body))

  t.assert.deepStrictEqual(await read('alice'), { data: { message: { title: 'hello', body: 'secret' } } })
  const denied = await read('bob')
  t.assert.deepStrictEqual(denied.data, { message: { title: 'hello', body: null } })
  t.assert.strictEqual(denied.errors[0].message, failed('body'))
})

test('composed directive policy - onDeny replaces the default denial error, and is awaited', async (t) => {
  t.plan(3)

  const app = await buildDirectiveApp(t, {
    onDeny: async (context, info) => new Error(`custom auth error on ${info.fieldName}`)
  })

  t.assert.deepStrictEqual((await query(app, 'anyScope', 'c')).errors[0].message, 'custom auth error on anyScope')
  t.assert.deepStrictEqual((await query(app, 'noChecks', 'c')).errors[0].message, 'custom auth error on noChecks')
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

test('composed directive policy - a check that throws does not deny what another check grants', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, {
    evaluate: (check, parent, args, context) => {
      if (check.scope === 'a') {
        throw new Error('scope service unavailable')
      }
      return context.auth.scopes.includes(check.scope)
    }
  })

  // OR: the check that passes decides, and the failing check's error is dropped.
  t.assert.deepStrictEqual(await query(app, 'anyScope', 'b'), { data: { anyScope: true } })
  // OR with nothing left to grant: the failing check explains the denial.
  t.assert.deepStrictEqual((await query(app, 'anyScope', 'c')).errors[0].message, 'scope service unavailable')
})

test('composed directive policy - a check that throws denies under AND', async (t) => {
  t.plan(1)

  const app = await buildDirectiveApp(t, {
    evaluate: (check, parent, args, context) => {
      if (check.scope === 'b') {
        throw new Error('scope service unavailable')
      }
      return context.auth.scopes.includes(check.scope)
    }
  })

  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a,b')).errors[0].message, 'scope service unavailable')
})

test('composed directive policy - a check rejection that is not an Error is a coded policy error', async (t) => {
  t.plan(2)

  const app = await buildDirectiveApp(t, {
    evaluate: () => { throw 'not an Error' } // eslint-disable-line no-throw-literal
  })

  const response = await query(app, 'anyScope', 'a')

  t.assert.deepStrictEqual(response.data, { anyScope: null })
  t.assert.deepStrictEqual(response.errors[0].message, 'Invalid auth policy on anyScope: not an Error')
})

test('composed directive policy - stops at the check that decides by default, and run: all runs every check', async (t) => {
  t.plan(4)

  const evaluated = []
  const evaluate = (check, parent, args, context) => {
    evaluated.push(check.scope)
    return context.auth.scopes.includes(check.scope)
  }

  const shortCircuit = await buildDirectiveApp(t, { evaluate })

  t.assert.deepStrictEqual(await query(shortCircuit, 'anyScope', 'a,b'), { data: { anyScope: true } })
  t.assert.deepStrictEqual(evaluated.splice(0), ['a'])

  const runAll = await buildDirectiveApp(t, { evaluate, run: 'all' })

  t.assert.deepStrictEqual(await query(runAll, 'anyScope', 'a,b'), { data: { anyScope: true } })
  t.assert.deepStrictEqual(evaluated.splice(0).sort(), ['a', 'b'])
})

test('composed directive policy - the checks are parsed once, when the plugin registers', async (t) => {
  t.plan(4)

  const parsed = []
  const app = await buildDirectiveApp(t, {
    parseCheck: (...args) => {
      parsed.push(args.length)
      return parseScopeCheck(args[0])
    }
  })

  // Every check of the schema, each with the check node alone.
  t.assert.strictEqual(parsed.length, 11)
  t.assert.ok(parsed.every(length => length === 1))

  t.assert.deepStrictEqual(await query(app, 'anyScope everyScope', 'a,b'), { data: { anyScope: true, everyScope: true } })
  t.assert.strictEqual(parsed.length, 11)
})

test('composed directive policy - protects a type', async (t) => {
  t.plan(2)

  const app = await register(t, {
    schema: `
      ${sdl}

      type Message @auth(checks: [{ scope: "a" }]) {
        title: String
      }

      type Query {
        message: Message
      }
    `,
    resolvers: { Query: { message: async () => ({ title: 'one' }) } },
    authDirective: 'auth',
    composedPolicy: directiveComposedPolicy
  })

  t.assert.deepStrictEqual(await query(app, 'message { title }', 'a'), { data: { message: { title: 'one' } } })
  t.assert.deepStrictEqual((await query(app, 'message { title }', 'b')).errors[0].message, failed('title'))
})

test('composed directive policy - the default denial replaces the value when schema replacement is enabled', async (t) => {
  t.plan(3)

  const app = await register(t, {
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
    resolvers: { Query: { message: async () => ({ title: 'one', secret: 'classified' }) } },
    authDirective: 'auth',
    composedPolicy: directiveComposedPolicy,
    outputPolicyErrors: { enabled: false, valueOverride: 'redacted' }
  })

  // Denying with `false` rather than an error is what lets the plugin replace the
  // value instead of reporting a field error.
  t.assert.deepStrictEqual(await query(app, 'message { title secret }', 'b'), {
    data: { message: { title: 'one', secret: 'redacted' } }
  })
  const granted = await query(app, 'message { title secret }', 'a')
  t.assert.deepStrictEqual(granted, { data: { message: { title: 'one', secret: 'classified' } } })
  t.assert.strictEqual(granted.errors, undefined)
})

test('composed directive policy - filters the introspection schema', async (t) => {
  t.plan(2)

  const app = await register(t, {
    schema: `
      ${sdl}

      type Query {
        open: Boolean
        secret: Boolean @auth(checks: [{ scope: "admin" }])
      }
    `,
    resolvers: { Query: { open: async () => true, secret: async () => true } },
    authDirective: 'auth',
    composedPolicy: directiveComposedPolicy,
    filterSchema: true
  })

  const fields = async scopes => (await query(app, '__type(name: "Query") { fields { name } }', scopes))
    .data.__type.fields.map(field => field.name)

  t.assert.deepStrictEqual(await fields('admin'), ['open', 'secret'])
  t.assert.deepStrictEqual(await fields('guest'), ['open'])
})

test('composed directive policy - a policy that cannot be resolved stops the plugin from registering', async (t) => {
  const cases = [
    // A check parseCheck rejects, on a field and on a type.
    ['type Query { field: Boolean @auth(checks: [{ scope: "" }]) }', directiveComposedPolicy, 'Invalid auth policy on Query.field: each check requires a non-empty scope'],
    ['type Message @auth(checks: [{ scope: "" }]) { title: String } type Query { message: Message }', directiveComposedPolicy, 'Invalid auth policy on Message: each check requires a non-empty scope'],
    // A rejection that is not an Error.
    ['type Query { field: Boolean @auth(checks: [{ scope: "a" }]) }', { ...directiveComposedPolicy, parseCheck: () => { throw 'not an Error' } }, 'Invalid auth policy on Query.field: not an Error'], // eslint-disable-line no-throw-literal
    // A parseCheck that rejects by returning an Error, as applyPolicy denies.
    ['type Query { field: Boolean @auth(checks: [{ scope: "a" }]) }', { ...directiveComposedPolicy, parseCheck: () => new Error('returned, not thrown') }, 'Invalid auth policy on Query.field: returned, not thrown'],
    // An enum value the generated directive does not define.
    ['type Query { field: Boolean @auth(checks: [{ scope: "a" }], relation: MAYBE) }', directiveComposedPolicy, 'Invalid auth policy on Query.field: relation must be either AND or OR']
  ]

  t.plan(cases.length * 2)

  for (const [schema, composedPolicy, message] of cases) {
    const error = await registerError(t, {
      schema: `${sdl}\n${schema}`,
      resolvers: {},
      authDirective: 'auth',
      composedPolicy
    })
    t.assert.strictEqual(error.code, 'MER_AUTH_ERR_INVALID_POLICY')
    t.assert.strictEqual(error.message, message)
  }
})

test('composed directive policy - a relation that is not an enum stops the plugin from registering', async (t) => {
  t.plan(1)

  // A hand written directive can declare `relation` with another type.
  const error = await registerError(t, {
    schema: `
      input AuthCheck { scope: String! }
      directive @auth(checks: [AuthCheck!]!, relation: String) on FIELD_DEFINITION

      type Query {
        field: Boolean @auth(checks: [{ scope: "a" }], relation: "or")
      }
    `,
    resolvers: {},
    authDirective: 'auth',
    composedPolicy: directiveComposedPolicy
  })

  t.assert.strictEqual(error.message, 'Invalid auth policy on Query.field: relation must be either AND or OR')
})

test('composed directive policy - an async parseCheck stops the plugin from registering', async (t) => {
  t.plan(2)

  const assertNoUnhandledRejection = noUnhandledRejection(t)
  const error = await registerError(t, {
    schema: `${sdl}\ntype Query { field: Boolean @auth(checks: [{ scope: "a" }]) }`,
    resolvers: {},
    authDirective: 'auth',
    composedPolicy: {
      ...directiveComposedPolicy,
      parseCheck: async () => { throw new Error('rejected asynchronously') }
    }
  })

  t.assert.strictEqual(error.message, 'Invalid auth policy on Query.field: parseCheck must be synchronous, it returned a promise')
  await assertNoUnhandledRejection()
})

test('composed directive policy - the schema must define the directive the plugin looks for', async (t) => {
  const cases = [
    // The SDL was generated for another directive: no field would be protected.
    `${composeDirectiveSdl('requires', 'scope: String!')}\ntype Query { field: Boolean @requires(checks: [{ scope: "a" }]) }`,
    // A directive of that name without a `checks` argument.
    'directive @auth on FIELD_DEFINITION\ntype Query { field: Boolean @auth }'
  ]

  t.plan(cases.length * 2)

  for (const schema of cases) {
    const error = await registerError(t, { schema, resolvers: {}, authDirective: 'auth', composedPolicy: directiveComposedPolicy })
    t.assert.strictEqual(error.code, 'MER_AUTH_ERR_INVALID_OPTS')
    t.assert.strictEqual(error.message, "Invalid options: the schema must define the @auth directive with a checks argument: add composeDirectiveSdl('auth') to it.")
  }
})

test('composed policy - a policy that cannot be resolved after a schema replacement denies its field', async (t) => {
  t.plan(6)

  // When a gateway replaces its schema the plugin cannot refuse to register: the
  // policies are resolved leniently, and a broken one denies its field. The reason
  // is logged, and the client is only told the policy is invalid.
  const schema = buildSchema(`
    ${sdl}

    type Query {
      broken: Boolean @auth(checks: [{ scope: "" }])
      wrongRelation: Boolean @auth(checks: [{ scope: "a" }], relation: MAYBE)
    }
  `)
  const { resolvePolicy, applyPolicy } = createComposedPolicy({ authDirective: 'auth', composedPolicy: directiveComposedPolicy })
  const policy = {
    Query: Object.fromEntries(Object.values(schema.getQueryType().getFields()).map(field => [field.name, field.astNode.directives]))
  }

  const logged = []
  const log = { error: (details, message) => logged.push({ ...details, message }) }
  const resolved = resolvePolicy(schema, policy, { strict: false, log })
  const context = { auth: { scopes: ['a'] } }

  t.assert.deepStrictEqual(logged, [
    { policy: 'Query.broken', reason: 'each check requires a non-empty scope', message: 'mercurius-auth: invalid auth policy, the field is denied' },
    { policy: 'Query.wrongRelation', reason: 'relation must be either AND or OR', message: 'mercurius-auth: invalid auth policy, the field is denied' }
  ])

  for (const fieldName of ['broken', 'wrongRelation']) {
    const result = await applyPolicy(resolved.Query[fieldName][0], null, {}, context, { fieldName })
    t.assert.strictEqual(result.code, 'MER_AUTH_ERR_INVALID_POLICY')
    t.assert.strictEqual(result.message, `Invalid auth policy on ${fieldName}: the policy is invalid`)
  }

  // Without a logger the field is denied all the same.
  t.assert.ok('invalid' in resolvePolicy(schema, policy, { strict: false }).Query.broken[0])
})

test('composed directive policy - a gateway registers while the service defining the directive is down', async (t) => {
  t.plan(2)

  const service = Fastify()
  t.after(() => service.close())
  service.register(mercuriusFederationPlugin, {
    schema: 'extend type Query { open: String }',
    resolvers: { Query: { open: () => 'ok' } }
  })
  await service.listen({ port: 0, host: '127.0.0.1' })

  const warnings = []
  const gateway = Fastify({
    logger: { level: 'warn', stream: { write: line => warnings.push(JSON.parse(line).msg) } }
  })
  t.after(() => gateway.close())
  gateway.register(mercuriusGateway, {
    gateway: {
      services: [
        { name: 'open', url: `http://127.0.0.1:${service.server.address().port}/graphql` },
        // The service that defines the composed directive, unreachable at startup.
        { name: 'protected', url: 'http://127.0.0.1:1/graphql', mandatory: false }
      ]
    }
  })
  gateway.register(mercuriusAuth, { authContext, authDirective: 'auth', composedPolicy: directiveComposedPolicy })
  await gateway.ready()

  t.assert.deepStrictEqual(await query(gateway, 'open'), { data: { open: 'ok' } })
  t.assert.ok(warnings.includes("mercurius-auth: the schema must define the @auth directive with a checks argument: add composeDirectiveSdl('auth') to it."))
})

test('composed directive policy - without a logger, a missing directive that is not required is skipped', async (t) => {
  t.plan(1)

  const { resolvePolicy } = createComposedPolicy({ authDirective: 'auth', composedPolicy: directiveComposedPolicy })

  t.assert.deepStrictEqual(resolvePolicy(buildSchema('type Query { open: String }'), {}, { strict: true, requireDirective: false }), {})
})

test('composed policy - the hooks are called on the composedPolicy object', async (t) => {
  t.plan(3)

  class ScopePolicy {
    constructor (superScope) {
      this.superScope = superScope
    }

    parseCheck (node) {
      return parseScopeCheck(node)
    }

    evaluate (check, parent, args, context) {
      return context.auth.scopes.includes(this.superScope) || context.auth.scopes.includes(check.scope)
    }

    onDeny (context, info) {
      return new Error(`${info.fieldName} requires ${this.superScope}`)
    }
  }

  const app = await buildDirectiveApp(t, undefined, { composedPolicy: new ScopePolicy('root') })

  t.assert.deepStrictEqual(await query(app, 'everyScope', 'root'), { data: { everyScope: true } })
  t.assert.deepStrictEqual(await query(app, 'everyScope', 'a,b'), { data: { everyScope: true } })
  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a')).errors[0].message, 'everyScope requires root')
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
  t.assert.deepStrictEqual((await query(app, 'anyScope', 'c')).errors[0].message, failed('anyScope'))
  t.assert.deepStrictEqual(await query(app, 'everyScope', 'a,b'), { data: { everyScope: true } })
  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a')).errors[0].message, failed('everyScope'))
})

test('composed external policy - an omitted or null relation uses defaultRelation', async (t) => {
  t.plan(3)

  const policy = {
    Query: {
      anyScope: { checks: [{ scope: 'a' }, { scope: 'b' }] },
      everyScope: { checks: [{ scope: 'a' }, { scope: 'b' }], relation: null }
    }
  }

  const or = await buildExternalApp(t, policy)
  t.assert.deepStrictEqual(await query(or, 'anyScope everyScope', 'a'), { data: { anyScope: true, everyScope: true } })

  const and = await buildExternalApp(t, policy, { defaultRelation: 'and' })
  t.assert.deepStrictEqual((await query(and, 'anyScope everyScope', 'a')).data, { anyScope: null, everyScope: null })
  t.assert.deepStrictEqual(await query(and, 'anyScope everyScope', 'a,b'), { data: { anyScope: true, everyScope: true } })
})

test('composed external policy - a policy value without checks denies', async (t) => {
  t.plan(2)

  const app = await buildExternalApp(t, {
    Query: {
      anyScope: 'admin',
      everyScope: { relation: 'or' }
    }
  })

  const response = await query(app, 'anyScope everyScope', 'admin')

  t.assert.deepStrictEqual(response.data, { anyScope: null, everyScope: null })
  t.assert.deepStrictEqual(response.errors.map(error => error.message).sort(), [failed('anyScope'), failed('everyScope')])
})

test('composed external policy - several policy values on a field are ANDed', async (t) => {
  t.plan(2)

  const app = await buildExternalApp(t, {
    Query: {
      everyScope: [{ checks: [{ scope: 'a' }] }, { checks: [{ scope: 'b' }] }]
    }
  })

  t.assert.deepStrictEqual(await query(app, 'everyScope', 'a,b'), { data: { everyScope: true } })
  t.assert.deepStrictEqual((await query(app, 'everyScope', 'a')).errors[0].message, failed('everyScope'))
})

test('composed external policy - stops at the check that decides by default', async (t) => {
  t.plan(2)

  const evaluated = []
  const app = await buildExternalApp(t, {
    Query: {
      everyScope: { checks: [{ scope: 'a' }, { scope: 'b' }], relation: 'and' }
    }
  }, {
    evaluate: (check, parent, args, context) => {
      evaluated.push(check.scope)
      return context.auth.scopes.includes(check.scope)
    }
  })

  t.assert.deepStrictEqual((await query(app, 'everyScope', 'b')).errors[0].message, failed('everyScope'))
  t.assert.deepStrictEqual(evaluated, ['a'])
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

test('composed external policy - the checks are validated once, when the plugin registers, with the check alone', async (t) => {
  t.plan(4)

  const validated = []
  const app = await buildExternalApp(t, {
    Query: {
      anyScope: { checks: [{ scope: 'a' }, { scope: 'b' }] }
    }
  }, {
    validate: (...args) => { validated.push(args) }
  })

  t.assert.deepStrictEqual(validated, [[{ scope: 'a' }], [{ scope: 'b' }]])
  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
  t.assert.deepStrictEqual(await query(app, 'anyScope', 'b'), { data: { anyScope: true } })
  t.assert.strictEqual(validated.length, 2)
})

test('composed external policy - the checks are read when the plugin registers', async (t) => {
  t.plan(2)

  const anyScope = { checks: [{ scope: 'a' }] }
  const app = await buildExternalApp(t, { Query: { anyScope } }, {
    validate: check => {
      if (typeof check.scope !== 'string') {
        throw new Error('each check requires a scope')
      }
    }
  })

  // A check added afterwards was never validated, and is not evaluated.
  anyScope.checks.push({ scope: 'b' })

  t.assert.deepStrictEqual((await query(app, 'anyScope', 'b')).data, { anyScope: null })
  t.assert.deepStrictEqual(await query(app, 'anyScope', 'a'), { data: { anyScope: true } })
})

test('composed external policy - a policy that cannot be resolved stops the plugin from registering', async (t) => {
  const validate = check => {
    if (check.scope === '') {
      throw new Error('each check requires a non-empty scope')
    }
  }
  const cases = [
    [{ Query: { anyScope: { checks: [{ scope: '' }] } } }, { validate }, 'Invalid auth policy on Query.anyScope: each check requires a non-empty scope'],
    [{ Query: { anyScope: { checks: [{ scope: 'a' }], relation: 'AND' } } }, {}, "Invalid auth policy on Query.anyScope: relation must be either 'and' or 'or'"],
    // A single check object, where a list is expected: plain JavaScript is not coerced.
    [{ Query: { anyScope: { checks: { scope: 'a' } } } }, {}, 'Invalid auth policy on Query.anyScope: checks must be an array'],
    [{ Query: { __typePolicy: { checks: [{ scope: '' }] } } }, { validate }, 'Invalid auth policy on Query: each check requires a non-empty scope'],
    // A validate that rejects by returning false, or an Error.
    [{ Query: { anyScope: { checks: [{ sope: 'a' }] } } }, { validate: check => typeof check.scope === 'string' }, 'Invalid auth policy on Query.anyScope: validate rejected the check'],
    [{ Query: { anyScope: { checks: [{ sope: 'a' }] } } }, { validate: () => new Error('each check requires a scope') }, 'Invalid auth policy on Query.anyScope: each check requires a scope'],
    // An empty list of policies would protect nothing, on a field or on a type.
    [{ Query: { anyScope: [] } }, {}, 'Invalid auth policy on Query.anyScope: a list of policies must not be empty'],
    [{ Query: { __typePolicy: [] } }, {}, 'Invalid auth policy on Query: a list of policies must not be empty']
  ]

  t.plan(cases.length)

  for (const [policy, composedPolicy, message] of cases) {
    const error = await registerError(t, {
      schema: 'type Query { anyScope: Boolean }',
      resolvers: {},
      mode: 'external',
      policy,
      composedPolicy: { evaluate: evaluateScopeCheck, ...composedPolicy }
    })
    t.assert.strictEqual(error.message, message)
  }
})

test('composed external policy - an async validate stops the plugin from registering', async (t) => {
  t.plan(2)

  const assertNoUnhandledRejection = noUnhandledRejection(t)
  const error = await registerError(t, {
    schema: 'type Query { anyScope: Boolean }',
    resolvers: {},
    mode: 'external',
    policy: { Query: { anyScope: { checks: [{ sope: 'a' }] } } },
    composedPolicy: {
      validate: async check => {
        if (check.scope === undefined) {
          throw new Error('each check requires a scope')
        }
      },
      evaluate: (check, parent, args, context) => check.scope === undefined || context.auth.scopes.includes(check.scope)
    }
  })

  t.assert.strictEqual(error.message, 'Invalid auth policy on Query.anyScope: validate must be synchronous, it returned a promise')
  await assertNoUnhandledRejection()
})

test('composed policy options - validates the options', async (t) => {
  const evaluate = () => true
  const parseCheck = () => ({})
  const invalid = [
    [{ applyPolicy: async () => true, composedPolicy: { evaluate, parseCheck } }, 'opts.applyPolicy and opts.composedPolicy cannot be used together.'],
    [{ composedPolicy: null }, 'opts.composedPolicy must be an object.'],
    [{ composedPolicy: {} }, 'opts.composedPolicy.evaluate must be a function.'],
    [{ composedPolicy: { evaluate, parseCheck, onDeny: 'nope' } }, 'opts.composedPolicy.onDeny must be a function.'],
    [{ composedPolicy: { evaluate, parseCheck, defaultRelation: 'OR' } }, "opts.composedPolicy.defaultRelation must be either 'and' or 'or'."],
    [{ composedPolicy: { evaluate, parseCheck, run: 'some' } }, "opts.composedPolicy.run must be either 'all' or 'first'."],
    [{ composedPolicy: { evaluate } }, 'opts.composedPolicy.parseCheck must be a function.'],
    [{ composedPolicy: { evaluate, parseCheck, validate: () => {} } }, 'opts.composedPolicy.validate is only used in external mode: use parseCheck in directive mode.'],
    [{ mode: 'external', composedPolicy: { evaluate, validate: 'nope' } }, 'opts.composedPolicy.validate must be a function.'],
    [{ mode: 'external', composedPolicy: { evaluate, parseCheck } }, 'opts.composedPolicy.parseCheck is only used in directive mode: use validate in external mode.']
  ]

  t.plan(invalid.length)

  for (const [opts, message] of invalid) {
    const error = await registerError(t, { schema: `${sdl}\ntype Query { field: Boolean }`, resolvers: {}, authDirective: 'auth', ...opts })
    t.assert.deepStrictEqual(error, new MER_AUTH_ERR_INVALID_OPTS(message))
  }
})

test('composed directive sdl - names the generated types after the directive', async (t) => {
  t.plan(6)

  const generated = composeDirectiveSdl()

  t.assert.ok(generated.includes('enum AuthRelation {'))
  t.assert.ok(generated.includes('input AuthCheck {'))
  t.assert.ok(generated.includes('requires: [String!]!'))
  t.assert.ok(generated.includes('directive @auth('))
  t.assert.ok(generated.includes('repeatable on OBJECT | FIELD_DEFINITION'))
  t.assert.ok(composeDirectiveSdl('canAccess', 'scope: String!').includes('enum CanAccessRelation {'))
})
