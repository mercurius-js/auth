# Auth directive

The auth directive is used as an identifier for protected fields within the GraphQL schema. This is expressed as a `string`.

```js
'use strict'

const Fastify = require('fastify')
const mercurius = require('mercurius')
const mercuriusAuth = require('mercurius-auth')

const app = Fastify()

const schema = `
  directive @auth(
    requires: Role = ADMIN,
  ) on OBJECT | FIELD_DEFINITION

  enum Role {
    ADMIN
    REVIEWER
    USER
    UNKNOWN
  }

  type Query {
    add(x: Int, y: Int): Int @auth(requires: USER)
  }
`

const resolvers = {
  Query: {
    add: async (_, { x, y }) => x + y
  }
}

app.register(mercurius, {
  schema,
  resolvers
})

app.register(mercuriusAuth, {
  authContext (context) {
    return {
      identity: context.reply.request.headers['x-user']
    }
  },
  async applyPolicy (authDirectiveAST, parent, args, context, info) {
    return context.auth.identity === 'admin'
  },
  authDirective: 'auth'
})

app.listen({ port: 3000 })
```

The auth directive can also be use at the type level, to wrap all fields of a type (useful when working with federated types).  You can nest auth directives this way as well to protect certain types/fields of a parent type.

```js
'use strict'

const Fastify = require('fastify')
const mercurius = require('mercurius')
const mercuriusAuth = require('mercurius-auth')

const app = Fastify()

const schema = `
  directive @auth(
    requires: Role = ADMIN,
  ) on OBJECT | FIELD_DEFINITION

  enum Role {
    ADMIN
    REVIEWER
    USER
    UNKNOWN
  }

  type Query {
    user: User
  }

  type User @auth(requires: USER) {
    id: Int
    name: String
    location: String @auth(requires: ADMIN)
  }
`

const resolvers = {
  Query: {
    add: async (_, { x, y }) => x + y
  }
}

app.register(mercurius, {
  schema,
  resolvers
})

app.register(mercuriusAuth, {
  authContext (context) {
    return {
      identity: context.reply.request.headers['x-user']
    }
  },
  async applyPolicy (authDirectiveAST, parent, args, context, info) {
    return context.auth.identity === 'admin'
  },
  authDirective: 'auth'
})

app.listen({ port: 3000 })
```

## Interfaces

The auth directive can also be used on an interface type or on an interface field, as long as the directive definition includes the `INTERFACE` location. GraphQL always resolves a field on the concrete object type, so the policy is applied to the matching fields of every object type that implements the interface. A directive on an interface type protects the fields declared by the interface; fields declared only by an implementation are not affected. The `info.parentType` received by `applyPolicy` is the implementing object type.

```graphql
directive @auth(
  requires: Role = ADMIN,
) on OBJECT | INTERFACE | FIELD_DEFINITION

interface Account {
  id: ID!
  email: String @auth(requires: ADMIN)
}

type User implements Account {
  id: ID!
  email: String
}
```

The same applies to interfaces in [external policy mode](external-policy.md).

## Unions and input types

The plugin protects fields when they are resolved, so a policy on a type that has no fields of its own applies to the fields where that type is used. This applies in directive mode, with the matching directive locations, and to the same types named in an external `policy`.

- A policy on a union type protects every field that returns the union. A member type reached through another field is not protected by the union's policy.
- A policy on an input type or an input field is checked where a client sends it: on every field that takes it in an argument, at any depth, when the argument's value holds it. A protected input field sent as `null` is checked too, and so is one with a default value in the schema. `applyPolicy` receives the field that takes the argument.

```graphql
directive @auth(
  requires: Role = ADMIN,
) on OBJECT | FIELD_DEFINITION | UNION | INPUT_FIELD_DEFINITION

union SearchResult @auth(requires: ADMIN) = User | Order

input UserInput {
  name: String
  salary: Int @auth(requires: ADMIN)
}

type Query {
  search(text: String): [SearchResult]
  updateUser(id: ID!, user: UserInput): User
}
```

Here `search` requires `ADMIN`, and `updateUser` requires it only when `user` holds a `salary`.

The plugin refuses to register with an auth directive on an argument or an enum value, or with a policy on an enum or scalar type: no field could check it. Put the policy on the field, or on an input type or input field.

## Multiple Directives

You can use multiple auth directives by registering the `mercurius-auth` plugin multiple times.

You must know that all the `authContext` functions will be executed in the order they are registered.

```js
'use strict'

const Fastify = require('fastify')
const mercurius = require('mercurius')
const mercuriusAuth = require('mercurius-auth')

const app = Fastify()

const schema = `
  directive @hasRole(
    type: String,
  ) on FIELD_DEFINITION

  directive @hasPermission(
    grant: String,
  ) on FIELD_DEFINITION

  type Query {
    read: [String] @hasPermission(grant: "read")
  }

  type Mutation {
    publish(txt: String): Int @hasRole(type: "publisher") @hasPermission(grant: "write")
  }
`

const resolvers = {
  Query: {
    read: async (_) => ['txt']
  },
  Mutation: {
    publish: async (_, { txt }) => 42
  }
}

app.register(mercurius, {
  schema,
  resolvers
})

app.register(mercuriusAuth, {
  authContext (context) {
    return {
      role: context.reply.request.headers['x-role']
    }
  },
  async applyPolicy (authDirectiveAST, parent, args, context, info) {
    return context.auth.role === 'publisher'
  },
  authDirective: 'hasRole'
})

app.register(mercuriusAuth, {
  authContext (context) {
    return {
      permission: context.reply.request.headers['x-permission']
    }
  },
  async applyPolicy (authDirectiveAST, parent, args, context, info) {
    return context.auth.permission === authDirectiveAST
      .arguments.find(arg => arg.name.value === 'grant').value.value
  },
  authDirective: 'hasPermission'
})

app.listen({ port: 3000 })
```

## Mutliple Auth Roles Directive

The auth directive can be modified to allow multiple roles to be passed in.

```js
'use strict'

const Fastify = require('fastify')
const mercurius = require('mercurius')
const mercuriusAuth = require('mercurius-auth')

const app = Fastify()

const schema = `
  directive @auth(requires: [Role]) on OBJECT | FIELD_DEFINITION

  enum Role {
    ADMIN
    USER
    UNKNOWN
  }

  type Query {
    add(x: Int, y: Int): Int @auth(requires: [ADMIN, USER])
    subtract(x: Int, y: Int): Int @auth(requires: [ADMIN])
  }
`

const resolvers = {
  Query: {
    add: async (_, { x, y }) => x + y,
    subtract: async (_, { x, y }) => x - y,
  },
}

app.register(mercurius, {
  schema,
  resolvers,
})

app.register(mercuriusAuth, {
  authContext(context) {
    return {
      user: {
        id: context.reply.request.headers['x-user-id'],
        role: context.reply.request.headers['x-user-role'],
      },
    }
  },
  async applyPolicy(policy, parent, args, context, info) {
    const userId = context?.auth?.user?.id
    const userRole = context?.auth?.user?.role ?? ''

    if (!userId)
      throw new Error('No Authorization was found in request.headers')

    const roles = [userRole]
    const requires = policy.arguments[0].value.values.map((roleEnum) =>
      roleEnum.value.toLowerCase()
    )

    const isAuthorized = roles.some((role) => requires.includes(role))
    if (isAuthorized) return true
    throw new Error(`Insufficient permission for ${info.fieldName}`)
  },
  authDirective: 'auth',
})

app.listen({ port: 3000 })
```