# Composed Policies

- [Why](#why)
- [Directive mode](#directive-mode)
- [External Policy mode](#external-policy-mode)
- [Relations](#relations)
- [Checks about the record](#checks-about-the-record)
- [Nesting checks](#nesting-checks)
- [Errors](#errors)
- [Relation to `@fastify/auth`](#relation-to-fastifyauth)
- [API](#api)

`applyPolicy` is called once per protected field and its single result allows or denies that field. When a field is protected by more than one condition — "an admin **or** the owner of the record" — the combination has to be written by hand in every `applyPolicy`.

With the `composedPolicy` option, the plugin does that combination for you: you provide a single check and the plugin composes the checks of a field with an `AND`/`OR` relation, the way [`@fastify/auth`](https://github.com/fastify/fastify-auth) composes verifiers for a route. The plugin builds the `applyPolicy` itself, so nothing else about it changes.

The plugin ships **no checks**: what a check contains, and what makes it pass, is entirely yours.

## Why

Composing by hand couples every policy to the shape of its checks:

```js
async applyPolicy (authDirectiveAST, parent, args, context, info) {
  const required = authDirectiveAST.arguments[0].value.values.map(value => value.value)
  // The AND/OR decision, the empty-list case and the error to return all live here,
  // repeated in every application.
  return required.some(scope => context.auth.scopes.includes(scope))
}
```

With a composed policy, the application supplies only the check — one required scope, and whether the caller holds it:

```js
app.register(mercuriusAuth, {
  authContext: context => ({ scopes: getScopes(context) }),
  authDirective: 'auth',
  composedPolicy: {
    parseCheck: node => ({ scope: node.fields.find(field => field.name.value === 'scope').value.value }),
    evaluate: (check, parent, args, context) => context.auth.scopes.includes(check.scope)
  }
})
```

## Directive mode

`composeDirectiveSdl` returns the SDL that defines the directive. Add it to the schema, and register the plugin with the same `authDirective` and a `composedPolicy`:

```js
'use strict'

const Fastify = require('fastify')
const mercurius = require('mercurius')
const mercuriusAuth = require('mercurius-auth')

const app = Fastify()

const schema = `
  ${mercuriusAuth.composeDirectiveSdl('auth', 'scope: String!')}

  type Query {
    add(x: Int, y: Int): Int @auth(checks: [{ scope: "admin" }, { scope: "owner" }], relation: OR)
    subtract(x: Int, y: Int): Int @auth(checks: [{ scope: "admin" }, { scope: "audit" }], relation: AND)
  }
`

const resolvers = {
  Query: {
    add: async (_, { x, y }) => x + y,
    subtract: async (_, { x, y }) => x - y
  }
}

app.register(mercurius, { schema, resolvers })

app.register(mercuriusAuth, {
  authContext (context) {
    return { scopes: (context.reply.request.headers['x-scopes'] ?? '').split(',') }
  },
  authDirective: 'auth',
  // A check is one required scope. `parseCheck` reads it out of the directive AST and
  // `evaluate` decides whether the caller holds it.
  composedPolicy: {
    parseCheck (node) {
      if (node.kind !== 'ObjectValue') {
        throw new Error('each check must be an object')
      }
      const scope = node.fields.find(field => field.name.value === 'scope')
      if (scope?.value.kind !== 'StringValue') {
        throw new Error('each check requires a scope')
      }
      return { scope: scope.value.value }
    },
    evaluate (check, parent, args, context) {
      return context.auth.scopes.includes(check.scope)
    }
  }
})

app.listen({ port: 3000 })
```

`add` is granted to a caller holding either scope, `subtract` only to a caller holding both.

The plugin reads every check of the schema when it registers, with `parseCheck`, and refuses to register if one of them cannot be read, or if the schema does not define the directive it looks for. A malformed check, or an SDL generated for another directive name, stops the application at startup instead of leaving a field unprotected or failing on every request.

The generated SDL defines three things, named after the directive so that several composed directives can coexist in one schema:

```graphql
enum AuthRelation {
  AND
  OR
}

input AuthCheck {
  scope: String!
}

directive @auth(
  checks: [AuthCheck!]!
  relation: AuthRelation
) repeatable on OBJECT | FIELD_DEFINITION
```

Add it to the schema as above, or with [`extendSchema`](https://mercurius.dev/#/docs/api/options?id=graphql-decorator) when the schema is built elsewhere — before the plugin registers:

```js
app.graphql.extendSchema(mercuriusAuth.composeDirectiveSdl('auth', 'scope: String!'))
```

A field with a single check can pass it directly — GraphQL coerces a single value where a list is expected, so `@auth(checks: { scope: "admin" })` is a list of one:

```graphql
type Query {
  add(x: Int, y: Int): Int @auth(checks: { scope: "admin" })
}
```

Because the directive is `repeatable`, repeating it on a field ANDs the composed policies — each occurrence is enforced independently:

```graphql
type Query {
  # (admin OR owner) AND (audit)
  add(x: Int, y: Int): Int
    @auth(checks: [{ scope: "admin" }, { scope: "owner" }], relation: OR)
    @auth(checks: [{ scope: "audit" }])
}
```

A composed directive works with [`filterSchema: true`](schema-filtering.md) like any other auth directive.

## External Policy mode

In External Policy mode the checks are read from the policy values mapped onto types and fields, so no SDL is involved:

```js
'use strict'

const Fastify = require('fastify')
const mercurius = require('mercurius')
const mercuriusAuth = require('mercurius-auth')

const app = Fastify()

const schema = `
  type Message {
    title: String
    message: String
    adminMessage: String
  }

  type Query {
    messages: [Message]
  }
`

app.register(mercurius, {
  schema,
  resolvers: {
    Query: {
      messages: async () => [{ title: 'one', message: 'one', adminMessage: 'admin one' }]
    }
  }
})

app.register(mercuriusAuth, {
  authContext (context) {
    return { scopes: (context.reply.request.headers['x-scopes'] ?? '').split(',') }
  },
  mode: 'external',
  policy: {
    Message: {
      __typePolicy: { checks: [{ scope: 'user' }] },
      adminMessage: { checks: [{ scope: 'admin' }, { scope: 'support' }], relation: 'or' }
    },
    Query: {
      messages: { checks: [{ scope: 'user' }, { scope: 'audit' }], relation: 'and' }
    }
  },
  composedPolicy: {
    // Optional: reject a malformed check when the plugin registers, the way
    // `parseCheck` does.
    validate (check) {
      if (typeof check.scope !== 'string') {
        throw new Error('each check requires a scope')
      }
    },
    evaluate (check, parent, args, context) {
      return context.auth.scopes.includes(check.scope)
    }
  }
})

app.listen({ port: 3000 })
```

The plugin reads the policy values when it registers: their checks are copied and validated then, and changing the `policy` object afterwards has no effect. A mapped value that carries no `checks` denies the field, so a policy value of another shape can never accidentally grant access. A field may map to a list of policy values, which are ANDed; an empty list would protect nothing, so the plugin refuses to register with one. A `checks` that is not a list — a single check object, for instance — is an authoring mistake, and the plugin refuses to register. Unlike the directive, where GraphQL coerces a single value into a list of one, a policy value is plain JavaScript and is not coerced.

## Relations

- `OR` (`'or'` in external mode) grants when any check passes.
- `AND` (`'and'`) grants only when every check passes.
- A field that does not specify a relation, or sets it to `null`, uses `defaultRelation`, which is `'or'` unless you set it.
- An **empty list of checks denies**: a protected field with nothing to satisfy must never pass.
- A relation spelled in any other way — `'AND'` in an external policy value, an enum value the generated directive does not define — is an authoring mistake, and the plugin refuses to register rather than compose it silently.

By default the checks of a field run in order, and evaluation stops at the first one that decides the outcome — a check that passes under OR, or one that fails under AND — as `@fastify/auth` does. Put the cheap checks first: under OR, an expensive check such as a database lookup then never runs once a cheap admin check has granted access. Set `run: 'all'` to run every check, concurrently, for instance when checks log or audit and must run under either relation:

```js
composedPolicy: { parseCheck, evaluate, run: 'all' }
```

## Checks about the record

`evaluate` receives the check and the arguments `applyPolicy` receives — `parent`, `args`, `context` and `info` — so a check can be about the record as well as about the caller. "An admin or the owner of the record":

```js
app.register(mercuriusAuth, {
  authContext: context => ({ user: getUser(context), scopes: getScopes(context) }),
  authDirective: 'auth',
  composedPolicy: {
    parseCheck: node => Object.fromEntries(node.fields.map(field => [field.name.value, field.value.value])),
    evaluate (check, parent, args, context) {
      if (check.owner === true) {
        return parent?.ownerId === context.auth.user.id
      }
      return context.auth.scopes.includes(check.scope)
    }
  }
})
```

```graphql
type Message {
  body: String @auth(checks: [{ owner: true }, { scope: "admin" }], relation: OR)
}
```

With [`filterSchema: true`](schema-filtering.md), checks also run for introspection queries, where `parent` is `null`.

The data a check needs about the caller is best derived once per request with [`authContext`](auth-context.md), which puts it on `context.auth` before the query executes. `evaluate` runs for every check of every protected field, so it should only read that data, not fetch it.

`authContext` runs for queries and mutations, not for subscriptions: in a subscription, `context.auth` is whatever the subscription's own [`context`](https://mercurius.dev/#/docs/subscriptions) put there, and a check that relies on it denies when it is missing.

The hooks are called on the `composedPolicy` object, so it can be an instance of a class whose methods use `this`.

## Nesting checks

`compose` is the combinator underneath the composed policies, exported for checks that are themselves compositions. It composes plain predicates over any value, so compositions nest without a depth limit:

```js
const { compose } = require('mercurius-auth')

// isAdmin OR (isOwner AND isVerified)
const check = compose([isAdmin, compose([isOwner, isVerified], 'and')], 'or')

if (await check(context)) { /* granted */ }
```

There is no depth limit, where `@fastify/auth` supports a single level of sub-arrays. A policy's own `checks` list is flat: to group checks within a policy, either compose them in `evaluate` — a check whose shape holds nested checks — or repeat the directive, which ANDs the composed policies of the field.

## Errors

A composed policy distinguishes three outcomes for a request:

| Outcome | Result |
| --- | --- |
| Granted | `true` — the resolver runs. |
| Denied | `false`, which the plugin reports as [`MER_AUTH_ERR_FAILED_POLICY_CHECK`](errors.md) naming the field. Provide `onDeny` to return your own error instead. |
| Denied by a check that failed | The error that `evaluate` threw or returned, returned as the field's error. |

A policy that cannot be read is not an outcome of a request: when `parseCheck` or `validate` rejects a check, or a relation is not one the plugin defines, the plugin refuses to register, with `MER_AUTH_ERR_INVALID_POLICY` naming the type or field. Either hook rejects by throwing or by returning an `Error`, and `validate` also by returning `false`. Both must be synchronous: a function that returns a promise is refused the same way.

When a [gateway](federation.md) replaces its schema the plugin cannot refuse to register, so a policy of the new schema that cannot be read denies its field with `MER_AUTH_ERR_INVALID_POLICY`. The reason is logged with the application's logger, and the client is only told that the policy is invalid. For the same reason a gateway does not require its initial schema to define the directive, since a service that defines it may be down when the gateway starts: the plugin logs a warning instead.

A check that throws is a check that did not pass, the way a `@fastify/auth` verifier that calls `done(err)` is: its error is reported only if the composition ends up denying, so one failing check cannot deny a field that another check grants under `OR`. A check passes only when `evaluate` returns exactly `true`: a returned `Error` fails it like a thrown one, and any other value, `'yes'` included, fails it too.

That error is what separates "you may not do this" from "authorization could not be established", which usually deserve different messages and status codes:

```js
composedPolicy: {
  parseCheck,
  evaluate (check, parent, args, context) {
    if (typeof context.auth === 'undefined') {
      throw new mercurius.ErrorWithProps('identity unavailable', { code: 'UNAUTHENTICATED' }, 401)
    }
    return context.auth.scopes.includes(check.scope)
  },
  onDeny (context, info) {
    return new mercurius.ErrorWithProps(`unauthorized on ${info.fieldName}`, { code: 'FORBIDDEN' }, 403)
  }
}
```

The errors that `evaluate` throws are returned to the client as they are, as they are for `applyPolicy`. Throw errors whose message is meant for the client, or remove internal details with mercurius' [`errorFormatter`](https://mercurius.dev/#/docs/api/options), so that a failing database lookup does not reveal its connection details.

A failure signalled with something that is not an `Error` denies the field with `MER_AUTH_ERR_INVALID_POLICY`, so a policy never grants access by mistake. `onDeny` may be async, and must likewise return (or resolve to) an `Error`: anything else denies with `MER_AUTH_ERR_INVALID_POLICY`, because a truthy non-`Error` would be read as a grant.

Leave `onDeny` out when using [schema replacement](schema-replacement.md). Replacement happens for a field whose policy returns `false`, and returning an error instead reports the error rather than replacing the value — which is the default denial's other advantage.

## Relation to `@fastify/auth`

The composed policies are the GraphQL counterpart of [`@fastify/auth`](https://github.com/fastify/fastify-auth): the same composition, applied at the seam a GraphQL field has rather than at a route's `preHandler`.

| `@fastify/auth` | Composed policies |
| --- | --- |
| `fastify.auth([verifier, ...], { relation })` per route | `checks` + `relation` per protected field, from the directive or the policy value |
| `defaultRelation`, default `'or'` | `defaultRelation`, default `'or'` |
| Verifiers are supplied by the application | Checks are supplied by the application: `parseCheck`/`validate` and `evaluate` |
| A verifier signals failure with `done(err)`, and its error is reported only when the composition fails | A check signals failure by returning `false`, or with an error by throwing, which is reported only when the composition denies |
| Short circuits by default; `run: 'all'` runs every verifier | Short circuits by default; `run: 'all'` runs every check, concurrently |
| One level of sub-arrays, combined with the opposite relation | `compose` nests without a limit; within a policy, group with a repeated directive or in `evaluate` |
| Rejects a relation that is neither `'or'` nor `'and'` | Refuses to register with a relation the mode does not define |
| `fastify.auth([])` throws `Missing auth functions` at wiring time | An empty `checks` list denies the field: a schema can declare one, and a denial is the fail-closed reading |
| Replies `401` on failure | Returns a GraphQL field error; use `onDeny` with mercurius' `ErrorWithProps` to choose the code and status |

## API

### The `composedPolicy` option

Pass `composedPolicy` to the plugin instead of `applyPolicy`. The plugin builds the `applyPolicy` from it, using its own `mode` and `authDirective`.

- **evaluate** `(check: any, parent: any, args: any, context: MercuriusContext, info: GraphQLResolveInfo) => boolean | Error | Promise<boolean | Error>` - judge one check of a protected field. Called once per check of the matching policy. The check passes only when it returns exactly `true`; throwing or returning an `Error` fails it as `applyPolicy` does, and that error becomes the field's error if the policy denies. Any other value, `'yes'` included, fails the check.
- **parseCheck** `(node: ValueNode) => any` (directive mode) - parse one element of the directive's `checks` list. It runs when the plugin registers; throw or return an `Error` to reject a malformed check. It must be synchronous.
- **validate** `(check: any) => void | boolean | Error` (optional, external mode) - validate one check of a policy value. It runs when the plugin registers; throw, or return `false` or an `Error`, to reject it. When omitted, checks are evaluated as supplied. It must be synchronous.
- **onDeny** `(context: MercuriusContext, info: GraphQLResolveInfo) => Error | Promise<Error>` (optional) - the error returned when the composition denies. Defaults to returning `false`, which the plugin reports as `MER_AUTH_ERR_FAILED_POLICY_CHECK`. It may be async, and must return (or resolve to) an `Error`: the field is denied with `MER_AUTH_ERR_INVALID_POLICY` if it returns anything else, since a truthy non-`Error` would otherwise be read as a grant.
- **defaultRelation** `'and' | 'or'` (optional, default: `'or'`) - the relation applied to a policy that does not specify one, or sets it to `null`.
- **run** `'first' | 'all'` (optional, default: `'first'`) - `'first'` evaluates the checks of a policy in order and stops at the first check that decides the outcome, `'all'` evaluates every check concurrently.

`parseCheck` is only used in directive mode and `validate` only in external mode: the plugin refuses the other mode's hook, rather than ignore it.

### `composeDirectiveSdl(authDirective, checkInput)`

Returns the SDL defining the composed directive: the `<Name>Relation` enum, the `<Name>Check` input and the repeatable `@<name>(checks, relation)` directive. `authDirective` defaults to `'auth'`, and the generated type names are derived from it. `checkInput` is the body of the `<Name>Check` input type, and defaults to `'requires: [String!]!'`.

### `compose(checks, relation, run)`

Composes checks — predicates over any value — into a single check combined by `relation` (default: `'or'`) and evaluated according to `run` (default: `'first'`). A check passes only when it returns (or resolves to) exactly `true`: a truthy value or a returned `Error` does not pass. An empty list of checks denies. Compositions nest.
