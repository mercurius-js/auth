'use strict'

const { test } = require('node:test')
const Fastify = require('fastify')
const mercurius = require('mercurius')
const mercuriusAuth = require('..')

const schema = `
  directive @auth(requires: Role = ADMIN) repeatable on OBJECT | FIELD_DEFINITION

  enum Role {
    ADMIN
    AUDITOR
  }

  type Account {
    owner: String
  }

  extend type Account @auth(requires: ADMIN) {
    balance: Int
  }

  type Ledger {
    total: Int
  }

  extend type Ledger @auth(requires: ADMIN)
  extend type Ledger @auth(requires: AUDITOR)

  type Query {
    account: Account
    ledger: Ledger
    open: String
  }
`

const resolvers = {
  Query: {
    account: async () => ({ owner: 'alice', balance: 1000 }),
    ledger: async () => ({ total: 42 }),
    open: async () => 'open'
  }
}

const build = async (t, opts) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, { schema, resolvers })
  app.register(mercuriusAuth, {
    authContext (context) {
      return { roles: (context.reply.request.headers['x-roles'] ?? '').split(',') }
    },
    async applyPolicy (authDirectiveAST, parent, args, context) {
      return context.auth.roles.includes(authDirectiveAST.arguments[0].value.value)
    },
    authDirective: 'auth',
    ...opts
  })

  await app.ready()
  return app
}

const query = async (app, source, roles = '') => {
  const response = await app.inject({
    method: 'POST',
    url: '/graphql',
    headers: { 'content-type': 'application/json', 'x-roles': roles },
    body: JSON.stringify({ query: source })
  })
  return response.json()
}

test('type extension - an auth directive on a type extension protects the type', async (t) => {
  t.plan(3)

  const app = await build(t)

  const denied = await query(app, '{ account { owner balance } }')
  t.assert.deepStrictEqual(denied.data, { account: { owner: null, balance: null } })
  t.assert.deepStrictEqual(denied.errors.map(error => error.message).sort(), [
    'Failed auth policy check on balance',
    'Failed auth policy check on owner'
  ])

  t.assert.deepStrictEqual(await query(app, '{ account { owner balance } }', 'ADMIN'), {
    data: { account: { owner: 'alice', balance: 1000 } }
  })
})

test('type extension - the auth directives of every type extension apply', async (t) => {
  t.plan(3)

  const app = await build(t)

  t.assert.deepStrictEqual((await query(app, '{ ledger { total } }', 'ADMIN')).data, { ledger: { total: null } })
  t.assert.deepStrictEqual((await query(app, '{ ledger { total } }', 'AUDITOR')).data, { ledger: { total: null } })
  t.assert.deepStrictEqual(await query(app, '{ ledger { total } }', 'ADMIN,AUDITOR'), { data: { ledger: { total: 42 } } })
})

test('type extension - the types protected on an extension are filtered from introspection', async (t) => {
  t.plan(2)

  const app = await build(t, { filterSchema: true })
  const fields = async roles => (await query(app, '{ __type(name: "Account") { fields { name } } }', roles)).data.__type

  t.assert.strictEqual(await fields(''), null)
  t.assert.deepStrictEqual(await fields('ADMIN'), { fields: [{ name: 'owner' }, { name: 'balance' }] })
})
