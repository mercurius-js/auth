'use strict'

const { test } = require('node:test')
const Fastify = require('fastify')
const mercurius = require('mercurius')
const mercuriusAuth = require('..')

const schema = `
  directive @auth on OBJECT | FIELD_DEFINITION

  type Query {
    open: String
    adminOnly: String @auth
  }

  type Mutation {
    ping: Boolean
  }
`

const build = async (t) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, {
    schema,
    resolvers: {
      Query: { open: async () => 'open', adminOnly: async () => 'admin' },
      Mutation: { ping: async () => true }
    }
  })
  app.register(mercuriusAuth, {
    async applyPolicy (authDirectiveAST, parent, args, context) {
      return context.reply.request.headers['x-admin'] === 'true'
    },
    authDirective: 'auth',
    filterSchema: true
  })

  await app.ready()
  return app
}

const introspect = async (app, body, admin = false) => {
  const response = await app.inject({
    method: 'POST',
    url: '/graphql',
    headers: { 'content-type': 'application/json', 'x-admin': String(admin) },
    body: JSON.stringify(body)
  })
  return response.json()
}

const typeFields = '__type(name: "Query") { fields { name } }'
const fieldNames = result => result.data.__type.fields.map(field => field.name)

const documents = [
  ['a top-level selection', { query: `{ ${typeFields} }` }],
  ['a fragment spread', { query: `query { ...F } fragment F on Query { ${typeFields} }` }],
  ['a nested fragment spread', { query: `query { ...F } fragment F on Query { ...G } fragment G on Query { ${typeFields} }` }],
  ['an inline fragment', { query: `query { ... on Query { ${typeFields} } }` }],
  ['an operation that follows a mutation', { query: `mutation M { ping } query Q { ${typeFields} }`, operationName: 'Q' }],
  ['an operation that follows another query', { query: `query P { open } query Q { ${typeFields} }`, operationName: 'Q' }]
]

for (const [label, body] of documents) {
  test(`introspection filter detection - filters introspection in ${label}`, async (t) => {
    t.plan(2)

    const app = await build(t)

    t.assert.deepStrictEqual(fieldNames(await introspect(app, body)), ['open'])
    t.assert.deepStrictEqual(fieldNames(await introspect(app, body, true)), ['open', 'adminOnly'])
  })
}

test('introspection filter detection - a document without introspection is not filtered', async (t) => {
  t.plan(2)

  const app = await build(t)

  const denied = await introspect(app, { query: '{ open adminOnly __typename }' })
  t.assert.deepStrictEqual(denied.data, { open: 'open', adminOnly: null, __typename: 'Query' })
  t.assert.strictEqual(denied.errors[0].message, 'Failed auth policy check on adminOnly')
})
