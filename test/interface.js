'use strict'

const { test } = require('node:test')
const Fastify = require('fastify')
const mercurius = require('mercurius')
const mercuriusAuth = require('..')

const accounts = [
  { __typename: 'User', id: '1', email: 'alice@example.com', name: 'Alice' },
  { __typename: 'Admin', id: '2', email: 'bob@example.com', level: 9 }
]

const resolvers = {
  Query: {
    account: async (_, { id }) => accounts.find(a => a.id === id),
    accounts: async () => accounts
  },
  Account: {
    resolveType: (obj) => obj.__typename
  }
}

function buildSchema ({ interfaceDirective = '', fieldDirective = '', extraDefinitions = '' } = {}) {
  return `
    directive @auth(requires: Role = ADMIN) on OBJECT | INTERFACE | FIELD_DEFINITION

    enum Role {
      ADMIN
      USER
    }

    interface Account ${interfaceDirective} {
      id: ID!
      email: String ${fieldDirective}
    }

    type User implements Account {
      id: ID!
      email: String
      name: String
    }

    type Admin implements Account {
      id: ID!
      email: String
      level: Int
    }

    ${extraDefinitions}

    type Query {
      account(id: ID!): Account
      accounts: [Account!]!
    }
  `
}

const directiveAuthOptions = {
  authContext (context) {
    return { identity: context.reply.request.headers['x-user'] }
  },
  async applyPolicy (authDirectiveAST, parent, args, context, info) {
    return context.auth.identity === 'admin'
  },
  authDirective: 'auth'
}

async function query (app, query, user) {
  const headers = { 'content-type': 'application/json' }
  if (user) {
    headers['x-user'] = user
  }
  const response = await app.inject({
    method: 'POST',
    headers,
    url: '/graphql',
    body: JSON.stringify({ query })
  })
  return JSON.parse(response.body)
}

function failedPolicy (fieldName, path, column) {
  return {
    message: `Failed auth policy check on ${fieldName}`,
    locations: [{ line: 1, column }],
    path
  }
}

test('interface - should protect a field with an auth directive on an interface field', async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, {
    schema: buildSchema({ fieldDirective: '@auth(requires: ADMIN)' }),
    resolvers
  })
  app.register(mercuriusAuth, directiveAuthOptions)

  t.assert.deepStrictEqual(await query(app, '{ account(id: "1") { id email } }'), {
    data: { account: { id: '1', email: null } },
    errors: [failedPolicy('email', ['account', 'email'], 25)]
  })

  t.assert.deepStrictEqual(await query(app, '{ account(id: "1") { id email } }', 'admin'), {
    data: { account: { id: '1', email: 'alice@example.com' } }
  })
})

test('interface - should protect an interface field on every implementation', async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, {
    schema: buildSchema({ fieldDirective: '@auth(requires: ADMIN)' }),
    resolvers
  })
  app.register(mercuriusAuth, directiveAuthOptions)

  t.assert.deepStrictEqual(await query(app, '{ accounts { id email } }'), {
    data: {
      accounts: [
        { id: '1', email: null },
        { id: '2', email: null }
      ]
    },
    errors: [
      failedPolicy('email', ['accounts', '0', 'email'], 17),
      failedPolicy('email', ['accounts', '1', 'email'], 17)
    ]
  })

  t.assert.deepStrictEqual(await query(app, '{ accounts { id email } }', 'admin'), {
    data: {
      accounts: [
        { id: '1', email: 'alice@example.com' },
        { id: '2', email: 'bob@example.com' }
      ]
    }
  })
})

test('interface - should protect an interface field selected through an inline fragment', async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, {
    schema: buildSchema({ fieldDirective: '@auth(requires: ADMIN)' }),
    resolvers
  })
  app.register(mercuriusAuth, directiveAuthOptions)

  t.assert.deepStrictEqual(await query(app, '{ account(id: "1") { ... on User { email name } } }'), {
    data: { account: { email: null, name: 'Alice' } },
    errors: [failedPolicy('email', ['account', 'email'], 36)]
  })
})

test('interface - should protect the interface fields with an auth directive on an interface type', async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, {
    schema: buildSchema({ interfaceDirective: '@auth(requires: ADMIN)' }),
    resolvers
  })
  app.register(mercuriusAuth, directiveAuthOptions)

  const { data, errors } = await query(app, '{ account(id: "2") { id email } }')
  t.assert.deepStrictEqual(data, { account: null })
  t.assert.deepStrictEqual(errors.map(e => e.message).sort(), [
    'Failed auth policy check on email',
    'Failed auth policy check on id'
  ])

  // Fields that only the implementation declares are not part of the interface
  t.assert.deepStrictEqual(await query(app, '{ account(id: "1") { ... on User { name } } }'), {
    data: { account: { name: 'Alice' } }
  })

  t.assert.deepStrictEqual(await query(app, '{ account(id: "2") { id email } }', 'admin'), {
    data: { account: { id: '2', email: 'bob@example.com' } }
  })
})

test('interface - should enforce both the interface policy and the implementation policy', async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  const calls = []
  app.register(mercurius, {
    schema: `
      directive @auth(requires: Role = ADMIN) on OBJECT | INTERFACE | FIELD_DEFINITION

      enum Role {
        ADMIN
        USER
      }

      interface Account {
        id: ID!
        email: String @auth(requires: USER)
      }

      type User implements Account {
        id: ID!
        email: String @auth(requires: ADMIN)
      }

      type Query {
        account(id: ID!): Account
      }
    `,
    resolvers: {
      Query: { account: resolvers.Query.account },
      Account: resolvers.Account
    }
  })
  app.register(mercuriusAuth, {
    ...directiveAuthOptions,
    async applyPolicy (authDirectiveAST, parent, args, context, info) {
      const requires = authDirectiveAST.arguments[0].value.value
      calls.push(`${info.parentType.name}.${info.fieldName}:${requires}`)
      return requires === 'USER' || context.auth.identity === 'admin'
    }
  })

  t.assert.deepStrictEqual(await query(app, '{ account(id: "1") { email } }', 'admin'), {
    data: { account: { email: 'alice@example.com' } }
  })
  t.assert.deepStrictEqual(calls.sort(), ['User.email:ADMIN', 'User.email:USER'])

  t.assert.deepStrictEqual(await query(app, '{ account(id: "1") { email } }'), {
    data: { account: { email: null } },
    errors: [failedPolicy('email', ['account', 'email'], 22)]
  })
})

test('interface - should protect the fields of an interface that implements a protected interface', async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, {
    schema: `
      directive @auth(requires: Role = ADMIN) on OBJECT | INTERFACE | FIELD_DEFINITION

      enum Role {
        ADMIN
        USER
      }

      interface Node {
        id: ID!
        secret: String @auth(requires: ADMIN)
      }

      interface Account implements Node {
        id: ID!
        secret: String
        email: String
      }

      type User implements Account & Node {
        id: ID!
        secret: String
        email: String
      }

      type Query {
        account(id: ID!): Account
      }
    `,
    resolvers: {
      Query: {
        account: async () => ({ __typename: 'User', id: '1', secret: 's3cr3t', email: 'alice@example.com' })
      },
      Account: { resolveType: (obj) => obj.__typename },
      Node: { resolveType: (obj) => obj.__typename }
    }
  })
  app.register(mercuriusAuth, directiveAuthOptions)

  t.assert.deepStrictEqual(await query(app, '{ account(id: "1") { email secret } }'), {
    data: { account: { email: 'alice@example.com', secret: null } },
    errors: [failedPolicy('secret', ['account', 'secret'], 28)]
  })
})

test('interface - should not fail when a protected interface has no implementations', async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, {
    schema: buildSchema({
      extraDefinitions: `
        interface Unused @auth(requires: ADMIN) {
          id: ID! @auth(requires: ADMIN)
        }
      `
    }),
    resolvers
  })
  app.register(mercuriusAuth, directiveAuthOptions)

  t.assert.deepStrictEqual(await query(app, '{ account(id: "1") { email } }'), {
    data: { account: { email: 'alice@example.com' } }
  })
})

test('interface - should protect the fields of an interface when JIT is enabled', async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, {
    schema: buildSchema({ fieldDirective: '@auth(requires: ADMIN)' }),
    resolvers,
    jit: 1
  })
  app.register(mercuriusAuth, directiveAuthOptions)

  for (let i = 0; i < 3; i++) {
    const { data, errors } = await query(app, '{ account(id: "1") { email } }')
    t.assert.deepStrictEqual(data, { account: { email: null } })
    t.assert.strictEqual(errors[0].message, 'Failed auth policy check on email')
  }
})

test('interface - should protect interface fields and types with an external policy', async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, {
    schema: buildSchema({
      extraDefinitions: `
        interface Profile {
          bio: String
        }

        type Person implements Profile {
          bio: String
        }
      `
    }).replace('accounts: [Account!]!', 'accounts: [Account!]!\n      profile: Profile'),
    resolvers: {
      ...resolvers,
      Query: {
        ...resolvers.Query,
        profile: async () => ({ __typename: 'Person', bio: 'private bio' })
      },
      Profile: { resolveType: (obj) => obj.__typename }
    }
  })
  app.register(mercuriusAuth, {
    authContext (context) {
      return { identity: context.reply.request.headers['x-user'] }
    },
    async applyPolicy (policy, parent, args, context, info) {
      return context.auth.identity === policy.requires
    },
    mode: 'external',
    policy: {
      Account: {
        email: { requires: 'admin' }
      },
      Profile: {
        __typePolicy: { requires: 'admin' }
      }
    }
  })

  t.assert.deepStrictEqual(await query(app, '{ account(id: "1") { id email } profile { bio } }'), {
    data: { account: { id: '1', email: null }, profile: { bio: null } },
    errors: [
      failedPolicy('email', ['account', 'email'], 25),
      failedPolicy('bio', ['profile', 'bio'], 43)
    ]
  })

  t.assert.deepStrictEqual(await query(app, '{ account(id: "1") { id email } profile { bio } }', 'admin'), {
    data: { account: { id: '1', email: 'alice@example.com' }, profile: { bio: 'private bio' } }
  })
})

test('interface - should replace the value of a protected interface field when output policy errors are disabled', async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, {
    schema: buildSchema({ fieldDirective: '@auth(requires: ADMIN)' }),
    resolvers
  })
  app.register(mercuriusAuth, {
    ...directiveAuthOptions,
    outputPolicyErrors: {
      enabled: false,
      valueOverride: 'redacted'
    }
  })

  t.assert.deepStrictEqual(await query(app, '{ accounts { id email } }'), {
    data: {
      accounts: [
        { id: '1', email: 'redacted' },
        { id: '2', email: 'redacted' }
      ]
    }
  })
})
