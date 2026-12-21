'use strict'

const { test } = require('node:test')
const Fastify = require('fastify')
const mercurius = require('mercurius')
const mercuriusAuth = require('..')

const roles = context => (context.reply.request.headers['x-roles'] ?? '').split(',')

const directiveOptions = {
  authDirective: 'auth',
  async applyPolicy (authDirectiveAST, parent, args, context) {
    return roles(context).includes(authDirectiveAST.arguments[0].value.value)
  }
}

const build = async (t, schema, resolvers, opts = directiveOptions) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, { schema, resolvers })
  app.register(mercuriusAuth, opts)

  await app.ready()
  return app
}

const registerError = async (t, schema, opts = directiveOptions) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, { schema })
  app.register(mercuriusAuth, opts)

  return app.ready().then(() => null, error => error)
}

const query = async (app, source, role = '') => {
  const response = await app.inject({
    method: 'POST',
    url: '/graphql',
    headers: { 'content-type': 'application/json', 'x-roles': role },
    body: JSON.stringify({ query: source })
  })
  return response.json()
}

const unionSchema = `
  directive @auth(requires: String) on OBJECT | FIELD_DEFINITION | UNION | INPUT_OBJECT | INPUT_FIELD_DEFINITION

  type Secret {
    value: String
  }

  type Other {
    value: String
  }

  union Result @auth(requires: "admin") = Secret | Other

  type Query {
    result: Result
    results: [Result!]!
    secret: Secret
  }
`

const unionResolvers = {
  Query: {
    result: async () => ({ value: 'secret' }),
    results: async () => [{ value: 'secret' }],
    secret: async () => ({ value: 'direct' })
  },
  Result: {
    resolveType: () => 'Secret'
  }
}

test('union policy - protects the fields that return the union', async (t) => {
  t.plan(5)

  const app = await build(t, unionSchema, unionResolvers)

  const denied = await query(app, '{ result { ... on Secret { value } } }')
  t.assert.deepStrictEqual(denied.data, { result: null })
  t.assert.strictEqual(denied.errors[0].message, 'Failed auth policy check on result')

  t.assert.strictEqual((await query(app, '{ results { __typename } }')).errors[0].message, 'Failed auth policy check on results')

  t.assert.deepStrictEqual(await query(app, '{ result { ... on Secret { value } } results { __typename } }', 'admin'), {
    data: { result: { value: 'secret' }, results: [{ __typename: 'Secret' }] }
  })

  // A member type reached without the union is not protected by the union's policy.
  t.assert.deepStrictEqual(await query(app, '{ secret { value } }'), { data: { secret: { value: 'direct' } } })
})

test('union policy - external mode', async (t) => {
  t.plan(2)

  const app = await build(t, unionSchema.replace('@auth(requires: "admin")', ''), unionResolvers, {
    mode: 'external',
    policy: { Result: { __typePolicy: 'admin' } },
    async applyPolicy (policy, parent, args, context) {
      return roles(context).includes(policy)
    }
  })

  t.assert.strictEqual((await query(app, '{ result { __typename } }')).errors[0].message, 'Failed auth policy check on result')
  t.assert.deepStrictEqual(await query(app, '{ result { __typename } }', 'admin'), { data: { result: { __typename: 'Secret' } } })
})

test('union policy - an external policy without a type policy protects nothing', async (t) => {
  t.plan(1)

  const app = await build(t, unionSchema.replace('@auth(requires: "admin")', ''), unionResolvers, {
    mode: 'external',
    policy: { Result: { value: 'admin' } },
    async applyPolicy () {
      return false
    }
  })

  t.assert.deepStrictEqual(await query(app, '{ result { __typename } }'), { data: { result: { __typename: 'Secret' } } })
})

const inputSchema = `
  directive @auth(requires: String) on OBJECT | FIELD_DEFINITION | INPUT_OBJECT | INPUT_FIELD_DEFINITION

  input Salary @auth(requires: "payroll") {
    amount: Int
  }

  input Person {
    name: String
    salary: Int @auth(requires: "hr")
    pay: Salary
    manager: Person
    reports: [Person!]
  }

  input Team {
    lead: Person
  }

  type Employee {
    name: String
    review(notes: Person): String
  }

  type Query {
    search(person: Person): String
    teams(teams: [Team]): String
    employee: Employee
    open(name: String): String
  }
`

const searched = (_, args) => JSON.stringify(args)

const inputResolvers = {
  Query: {
    search: searched,
    teams: searched,
    employee: async () => ({ name: 'alice', review: 'reviewed' }),
    open: searched
  }
}

test('input policy - an input field is checked when it is sent', async (t) => {
  t.plan(6)

  const app = await build(t, inputSchema, inputResolvers)

  // Not sent: the field is not checked.
  t.assert.deepStrictEqual(await query(app, '{ search(person: { name: "bob" }) }'), {
    data: { search: '{"person":{"name":"bob"}}' }
  })
  t.assert.deepStrictEqual(await query(app, '{ search }'), { data: { search: '{}' } })

  const denied = await query(app, '{ search(person: { salary: 1 }) }')
  t.assert.deepStrictEqual(denied.data, { search: null })
  t.assert.strictEqual(denied.errors[0].message, 'Failed auth policy check on search')

  // Sent as null: an update can clear a value with it.
  t.assert.strictEqual((await query(app, '{ search(person: { salary: null }) }')).errors[0].message, 'Failed auth policy check on search')

  t.assert.deepStrictEqual(await query(app, '{ search(person: { salary: 1 }) }', 'hr'), {
    data: { search: '{"person":{"salary":1}}' }
  })
})

test('input policy - an input type is checked when it is sent, even as null', async (t) => {
  t.plan(3)

  const app = await build(t, inputSchema, inputResolvers)

  t.assert.strictEqual((await query(app, '{ search(person: { pay: { amount: 1 } }) }')).errors[0].message, 'Failed auth policy check on search')
  t.assert.strictEqual((await query(app, '{ search(person: { pay: null }) }')).errors[0].message, 'Failed auth policy check on search')
  t.assert.deepStrictEqual(await query(app, '{ search(person: { pay: { amount: 1 } }) }', 'payroll'), {
    data: { search: '{"person":{"pay":{"amount":1}}}' }
  })
})

test('input policy - protected inputs are found at any depth', async (t) => {
  t.plan(5)

  const app = await build(t, inputSchema, inputResolvers)
  const denial = async source => (await query(app, source)).errors?.[0].message

  t.assert.strictEqual(await denial('{ search(person: { manager: { manager: { salary: 1 } } }) }'), 'Failed auth policy check on search')
  t.assert.strictEqual(await denial('{ search(person: { reports: [{ name: "a" }, { salary: 1 }] }) }'), 'Failed auth policy check on search')
  t.assert.strictEqual(await denial('{ teams(teams: [null, { lead: { salary: 1 } }]) }'), 'Failed auth policy check on teams')
  t.assert.strictEqual(await denial('{ teams(teams: [{ lead: { name: "a", reports: null } }]) }'), undefined)
  t.assert.strictEqual(await denial('{ open(name: "a") }'), undefined)
})

test('input policy - every policy the value holds must pass, each checked once', async (t) => {
  t.plan(3)

  let calls = 0
  const app = await build(t, inputSchema, inputResolvers, {
    ...directiveOptions,
    async applyPolicy (...args) {
      calls++
      return directiveOptions.applyPolicy(...args)
    }
  })
  const source = '{ search(person: { salary: 1, reports: [{ salary: 2 }, { salary: 3, pay: { amount: 1 } }] }) }'

  t.assert.strictEqual((await query(app, source, 'hr')).errors[0].message, 'Failed auth policy check on search')
  calls = 0
  t.assert.deepStrictEqual((await query(app, source, 'hr,payroll')).errors, undefined)
  t.assert.strictEqual(calls, 2)
})

test('input policy - protects a field without a resolver of its own', async (t) => {
  t.plan(2)

  const app = await build(t, inputSchema, inputResolvers)

  t.assert.deepStrictEqual(await query(app, '{ employee { review(notes: { name: "a" }) } }'), { data: { employee: { review: 'reviewed' } } })
  t.assert.strictEqual((await query(app, '{ employee { review(notes: { salary: 1 }) } }')).errors[0].message, 'Failed auth policy check on review')
})

test('input policy - an input type holding a protected one through a cycle is protected', async (t) => {
  t.plan(2)

  const app = await build(t, `
    directive @auth(requires: String) on FIELD_DEFINITION | INPUT_FIELD_DEFINITION

    input A {
      b: B
      p: P
    }

    input B {
      a: A
    }

    input P {
      secret: String @auth(requires: "admin")
    }

    type Query {
      take(b: B): String
    }
  `, { Query: { take: searched } })

  t.assert.strictEqual((await query(app, '{ take(b: { a: { p: { secret: "x" } } }) }')).errors[0].message, 'Failed auth policy check on take')
  t.assert.deepStrictEqual(await query(app, '{ take(b: { a: { p: { secret: "x" } } }) }', 'admin'), {
    data: { take: '{"b":{"a":{"p":{"secret":"x"}}}}' }
  })
})

test('input policy - external mode', async (t) => {
  t.plan(3)

  const app = await build(t, inputSchema.replace(/@auth\(requires: "\w+"\)/g, ''), inputResolvers, {
    mode: 'external',
    policy: {
      Person: { salary: 'hr' },
      Salary: { __typePolicy: ['payroll'] }
    },
    async applyPolicy (policy, parent, args, context) {
      return roles(context).includes(policy)
    }
  })

  t.assert.strictEqual((await query(app, '{ search(person: { salary: 1 }) }')).errors[0].message, 'Failed auth policy check on search')
  t.assert.strictEqual((await query(app, '{ search(person: { pay: { amount: 1 } }) }', 'hr')).errors[0].message, 'Failed auth policy check on search')
  t.assert.deepStrictEqual((await query(app, '{ search(person: { name: "a" }) }')).data, { search: '{"person":{"name":"a"}}' })
})

test('unenforced policies - an auth directive where no field can be protected is refused', async (t) => {
  const cases = [
    [
      'directive @auth on FIELD_DEFINITION | ARGUMENT_DEFINITION\ntype Query { users(deleted: Boolean @auth): String }',
      'Usage error: the @auth directive is not supported on the argument Query.users(deleted:): put it on the field, or on an input type or input field.'
    ],
    [
      'directive @auth on FIELD_DEFINITION | ARGUMENT_DEFINITION\ninterface Node { users(deleted: Boolean @auth): String }\ntype Query implements Node { users(deleted: Boolean): String }',
      'Usage error: the @auth directive is not supported on the argument Node.users(deleted:): put it on the field, or on an input type or input field.'
    ],
    [
      'directive @auth on FIELD_DEFINITION | ENUM_VALUE\nenum Role { USER ADMIN @auth }\ntype Query { role: Role }',
      'Usage error: the @auth directive is not supported on the enum value Role.ADMIN: put it on the field, or on an input type or input field.'
    ],
    [
      'directive @auth on FIELD_DEFINITION | ENUM\nenum Role @auth { USER ADMIN }\ntype Query { role: Role }',
      'Usage error: an auth policy is not supported on the enum type Role: put it on the fields that return it.'
    ],
    [
      'directive @auth on FIELD_DEFINITION | SCALAR\nscalar Secret @auth\ntype Query { secret: Secret }',
      'Usage error: an auth policy is not supported on the scalar type Secret: put it on the fields that return it.'
    ]
  ]
  t.plan(cases.length)

  for (const [schema, message] of cases) {
    const error = await registerError(t, schema, { ...directiveOptions, applyPolicy: async () => true })
    t.assert.strictEqual(error?.message, message)
  }
})

test('unenforced policies - an external policy on an enum or scalar type is refused', async (t) => {
  t.plan(2)

  const schema = 'enum Role { USER ADMIN }\nscalar Secret\ntype Query { role: Role secret: Secret }'
  const external = policy => ({ mode: 'external', policy, applyPolicy: async () => true })

  t.assert.strictEqual((await registerError(t, schema, external({ Role: { __typePolicy: true } })))?.message,
    'Usage error: an auth policy is not supported on the enum type Role: put it on the fields that return it.')
  t.assert.strictEqual((await registerError(t, schema, external({ Secret: { __typePolicy: true } })))?.message,
    'Usage error: an auth policy is not supported on the scalar type Secret: put it on the fields that return it.')
})
