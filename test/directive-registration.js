'use strict'

const { test } = require('node:test')
const Fastify = require('fastify')
const mercurius = require('mercurius')
const { mercuriusFederationPlugin } = require('@mercuriusjs/federation')
const mercuriusGateway = require('@mercuriusjs/gateway')
const mercuriusAuth = require('..')

const schema = `
  directive @auth on OBJECT | FIELD_DEFINITION

  type Account {
    secret: String @auth
    count: Int @auth
  }

  type Query {
    account: Account
  }
`

const resolvers = { Query: { account: async () => ({ secret: 'secret', count: 1 }) } }

const register = (t, opts) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, { schema, resolvers })
  app.register(mercuriusAuth, { applyPolicy: async () => false, ...opts })
  return app
}

test('directive registration - an authDirective the schema does not define is refused', async (t) => {
  t.plan(2)

  const error = await register(t, { authDirective: 'Auth' }).ready().then(() => null, error => error)

  t.assert.strictEqual(error?.code, 'MER_AUTH_ERR_INVALID_OPTS')
  t.assert.strictEqual(error?.message, 'Invalid options: the schema must define the @Auth directive named by opts.authDirective.')
})

test('directive registration - a gateway only warns when its schema does not define the directive', async (t) => {
  t.plan(2)

  const service = Fastify()
  t.after(() => service.close())
  service.register(mercuriusFederationPlugin, {
    schema: 'extend type Query { open: String }',
    resolvers: { Query: { open: () => 'open' } }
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
        // The service that defines the directive, unreachable at startup.
        { name: 'protected', url: 'http://127.0.0.1:1/graphql', mandatory: false }
      ]
    }
  })
  gateway.register(mercuriusAuth, { authDirective: 'auth', applyPolicy: async () => false })
  await gateway.ready()

  const response = await gateway.inject({ method: 'POST', url: '/graphql', body: { query: '{ open }' } })
  t.assert.deepStrictEqual(response.json(), { data: { open: 'open' } })
  t.assert.ok(warnings.includes('mercurius-auth: the schema must define the @auth directive named by opts.authDirective.'))
})

test('directive registration - output replacement on a field that is not a String', async (t) => {
  t.plan(2)

  // Without a valueOverride, the denied field is replaced with null.
  const app = register(t, { authDirective: 'auth', outputPolicyErrors: { enabled: false } })
  const response = await app.inject({ method: 'POST', url: '/graphql', body: { query: '{ account { secret count } }' } })
  t.assert.deepStrictEqual(response.json(), { data: { account: { secret: null, count: null } } })

  // A valueOverride can only replace a String.
  const error = await register(t, { authDirective: 'auth', outputPolicyErrors: { enabled: false, valueOverride: 'hidden' } })
    .ready().then(() => null, error => error)
  t.assert.strictEqual(error?.message, 'Failed auth policy check on You can not do a replacement on a GraphQL scalar type that is not a String')
})
