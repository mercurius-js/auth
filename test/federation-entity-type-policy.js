'use strict'

const { test } = require('node:test')
const Fastify = require('fastify')
const { mercuriusFederationPlugin } = require('@mercuriusjs/federation')
const mercuriusAuth = require('..')

const user = { id: 'u1', name: 'alice', ssn: '123-45-6789' }

const resolvers = {
  Query: {
    me: async () => user
  },
  User: {
    __resolveReference: async ({ id }) => ({ ...user, id })
  }
}

const authContext = context => ({ roles: (context.reply.request.headers['x-roles'] ?? '').split(',') })

const build = async (t, schema, opts) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercuriusFederationPlugin, { schema, resolvers })
  app.register(mercuriusAuth, { authContext, ...opts })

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

const entities = '{ _entities(representations: [{ __typename: "User", id: "u1" }]) { ... on User { name ssn } } }'

const directiveSchema = `
  directive @auth(requires: String) on OBJECT | FIELD_DEFINITION

  extend type Query {
    me: User
  }

  type User @key(fields: "id") @auth(requires: "admin") {
    id: ID!
    name: String
    ssn: String
  }
`

const directiveOptions = {
  authDirective: 'auth',
  async applyPolicy (authDirectiveAST, parent, args, context) {
    return context.auth.roles.includes(authDirectiveAST.arguments[0].value.value)
  }
}

const externalSchema = `
  extend type Query {
    me: User
  }

  type User @key(fields: "id") {
    id: ID!
    name: String
    ssn: String
  }
`

const externalOptions = {
  mode: 'external',
  policy: { User: { __typePolicy: 'admin' } },
  async applyPolicy (policy, parent, args, context) {
    return context.auth.roles.includes(policy)
  }
}

for (const [mode, schema, opts] of [['directive', directiveSchema, directiveOptions], ['external', externalSchema, externalOptions]]) {
  test(`federation entity type policy - ${mode} mode - protects the fields of an entity reached through a query`, async (t) => {
    t.plan(3)

    const app = await build(t, schema, opts)

    const denied = await query(app, '{ me { name ssn } }')
    t.assert.deepStrictEqual(denied.data, { me: { name: null, ssn: null } })
    t.assert.deepStrictEqual(denied.errors.map(error => error.message).sort(), [
      'Failed auth policy check on name',
      'Failed auth policy check on ssn'
    ])

    t.assert.deepStrictEqual(await query(app, '{ me { name ssn } }', 'admin'), {
      data: { me: { name: 'alice', ssn: '123-45-6789' } }
    })
  })

  test(`federation entity type policy - ${mode} mode - protects an entity resolved by reference`, async (t) => {
    t.plan(3)

    const app = await build(t, schema, opts)

    const denied = await query(app, entities)
    t.assert.deepStrictEqual(denied.data, { _entities: [null] })
    t.assert.strictEqual(denied.errors[0].message, 'Failed auth policy check on _entities')

    t.assert.deepStrictEqual(await query(app, entities, 'admin'), {
      data: { _entities: [{ name: 'alice', ssn: '123-45-6789' }] }
    })
  })
}
