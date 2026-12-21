'use strict'

const { test } = require('node:test')
const FakeTimers = require('@sinonjs/fake-timers')
const { promisify } = require('node:util')
const Fastify = require('fastify')
const mercurius = require('mercurius')
const { mercuriusFederationPlugin, buildFederationSchema } = require('@mercuriusjs/federation')
const mercuriusGateway = require('@mercuriusjs/gateway')
const mercuriusAuth = require('..')

const immediate = promisify(setImmediate)

const isAdmin = context => context.reply.request.headers['x-user'] === 'admin'

const fieldsOf = async (app, typeName, user) => {
  const response = await app.inject({
    method: 'POST',
    url: '/graphql',
    headers: { 'content-type': 'application/json', 'x-user': user },
    body: JSON.stringify({ query: `{ __type(name: "${typeName}") { fields { name } } }` })
  })
  return response.json().data.__type?.fields.map(field => field.name) ?? null
}

const buildInterfaceApp = async (t, schema) => {
  const app = Fastify()
  t.after(() => app.close())

  app.register(mercurius, { schema, resolvers: { Query: { me: async () => ({ id: 1, email: 'e', extra: 'x' }) } } })
  app.register(mercuriusAuth, {
    authDirective: 'auth',
    filterSchema: true,
    async applyPolicy (authDirectiveAST, parent, args, context) {
      return isAdmin(context)
    }
  })

  await app.ready()
  return app
}

test('introspection filter consistency - an interface field policy hides the field on the implementations', async (t) => {
  t.plan(4)

  const app = await buildInterfaceApp(t, `
    directive @auth on OBJECT | INTERFACE | FIELD_DEFINITION

    interface Account {
      id: ID
      email: String @auth
    }

    type User implements Account {
      id: ID
      email: String
      extra: String
    }

    type Query {
      me: User
    }
  `)

  t.assert.deepStrictEqual(await fieldsOf(app, 'Account', 'user'), ['id'])
  t.assert.deepStrictEqual(await fieldsOf(app, 'User', 'user'), ['id', 'extra'])
  t.assert.deepStrictEqual(await fieldsOf(app, 'Account', 'admin'), ['id', 'email'])
  t.assert.deepStrictEqual(await fieldsOf(app, 'User', 'admin'), ['id', 'email', 'extra'])
})

test('introspection filter consistency - an interface type policy hides the implementations', async (t) => {
  t.plan(2)

  const app = await buildInterfaceApp(t, `
    directive @auth on OBJECT | INTERFACE | FIELD_DEFINITION

    interface Account @auth {
      id: ID
      email: String
    }

    type User implements Account {
      id: ID
      email: String
      extra: String
    }

    type Query {
      me: User
      open: String
    }
  `)

  // An object type that implements a hidden interface is hidden as a whole.
  t.assert.deepStrictEqual(await fieldsOf(app, 'User', 'user'), null)
  t.assert.deepStrictEqual(await fieldsOf(app, 'User', 'admin'), ['id', 'email', 'extra'])
})

test('introspection filter consistency - registrations sharing an applyPolicy keep their own policy after a gateway refresh', async (t) => {
  t.plan(2)

  const clock = FakeTimers.install({
    shouldAdvanceTime: true,
    advanceTimeDelta: 40,
    toNotFake: ['nextTick', 'queueMicrotask']
  })
  t.after(() => clock.uninstall())

  const resolvers = {
    Query: { me: () => ({ id: 'u1', name: 'John', lastName: 'Doe', email: 'e' }) },
    User: { __resolveReference: user => user }
  }
  const directives = `
    directive @auth1 on OBJECT | FIELD_DEFINITION
    directive @auth2 on OBJECT | FIELD_DEFINITION
  `

  const userService = Fastify()
  const gateway = Fastify()
  t.after(async () => {
    await gateway.close()
    await userService.close()
  })

  userService.register(mercuriusFederationPlugin, {
    schema: `
      ${directives}

      extend type Query {
        me: User
      }

      type User @key(fields: "id") {
        id: ID!
        name: String @auth1
        email: String @auth2
      }
    `,
    resolvers
  })
  await userService.listen({ port: 0, host: '127.0.0.1' })

  gateway.register(mercuriusGateway, {
    gateway: {
      services: [{ name: 'user', url: `http://127.0.0.1:${userService.server.address().port}/graphql` }],
      pollingInterval: 2000
    }
  })

  // One applyPolicy shared by two registrations.
  const applyPolicy = async (authDirectiveAST, parent, args, context) => isAdmin(context)
  gateway.register(mercuriusAuth, { authDirective: 'auth1', filterSchema: true, applyPolicy })
  gateway.register(mercuriusAuth, { authDirective: 'auth2', filterSchema: true, applyPolicy })
  await gateway.ready()

  t.assert.deepStrictEqual(await fieldsOf(gateway, 'User', 'user'), ['id'])

  userService.graphql.replaceSchema(buildFederationSchema(`
    ${directives}

    extend type Query {
      me: User
    }

    type User @key(fields: "id") {
      id: ID!
      name: String @auth1
      lastName: String @auth1
      email: String @auth2
    }
  `))
  userService.graphql.defineResolvers(resolvers)

  await clock.tickAsync(2000)
  await immediate()
  await immediate()

  t.assert.deepStrictEqual(await fieldsOf(gateway, 'User', 'user'), ['id'])
})
