import fastify, { FastifyPluginAsync } from 'fastify'
import { DirectiveNode, GraphQLResolveInfo, ValueNode } from 'graphql'
import { MercuriusContext } from 'mercurius'
import { expect } from 'tstyche'
import mercuriusAuth, {
  ApplyPolicyHandler,
  AuthCheck,
  AuthContextHandler,
  AuthRelation,
  ComposedPolicy,
  MercuriusAuthComposedDirectiveOptions,
  MercuriusAuthComposedExternalPolicyOptions,
  MercuriusAuthContext,
  MercuriusAuthOptions,
  compose,
  composeDirectiveSdl
} from '..'

const app = fastify()

// The package is CommonJS: the default import resolves to the plugin itself, not
// to the module namespace object, under every module mode.
expect(mercuriusAuth).type.toBe<FastifyPluginAsync<MercuriusAuthOptions>>()

// 1. BASIC USAGE: DEFAULT TYPES
app.register(mercuriusAuth, {
  authDirective: 'auth',
  async applyPolicy (authDirectiveAST, parent, args, context, info) {
    expect(authDirectiveAST).type.toBe<any>()
    expect(parent).type.toBe<any>()
    expect(args).type.toBe<any>()
    expect(context).type.toBe<MercuriusContext>()
    expect(info).type.toBe<GraphQLResolveInfo>()
    expect(context.auth).type.toBe<MercuriusAuthContext | undefined>()
    return true
  },
  authContext (context) {
    expect(context).type.toBe<MercuriusContext>()
    return {}
  }
})

// 2. Using options as object without generic
interface CustomParent {
  parent: Record<string, any>;
}

interface CustomArgs {
  arg: Record<string, any>;
}

interface CustomContext extends MercuriusContext {
  auth?: { identity?: string };
}

const authOptions: MercuriusAuthOptions = {
  filterSchema: true,
  authDirective: 'auth',
  async applyPolicy (
    authDirectiveAST: DirectiveNode,
    parent: CustomParent,
    args: CustomArgs,
    context: CustomContext,
    info
  ) {
    expect(authDirectiveAST).type.toBe<DirectiveNode>()
    expect(parent).type.toBe<CustomParent>()
    expect(args).type.toBe<CustomArgs>()
    expect(context).type.toBe<CustomContext>()
    expect(info).type.toBe<GraphQLResolveInfo>()
    expect(context?.auth?.identity).type.toBe<string | undefined>()
    return true
  },
  authContext (context: CustomContext) {
    expect(context).type.toBe<CustomContext>()
    return { identity: context.reply.request.headers['x-auth'] }
  }
}

app.register(mercuriusAuth, authOptions)

// 3. Using options as object with generics
const authOptionsWithGenerics: MercuriusAuthOptions<CustomParent, CustomArgs, CustomContext> = {
  authDirective: 'auth',
  async applyPolicy (authDirectiveAST, parent, args, context, info) {
    expect(authDirectiveAST).type.toBe<any>()
    expect(parent).type.toBe<CustomParent>()
    expect(args).type.toBe<CustomArgs>()
    expect(context).type.toBe<CustomContext>()
    expect(info).type.toBe<GraphQLResolveInfo>()
    expect(context?.auth?.identity).type.toBe<string | undefined>()
    return true
  },
  authContext (context) {
    expect(context).type.toBe<CustomContext>()
    return { identity: context.reply.request.headers['x-auth'] }
  }
}

app.register(mercuriusAuth, authOptionsWithGenerics)

// 4. creating functions using types handlers
const authContext: AuthContextHandler<CustomContext> = (context) => {
  expect(context).type.toBe<CustomContext>()
  return { identity: context.reply.request.headers['x-auth'] }
}

const applyPolicy: ApplyPolicyHandler<{}, {}, CustomContext> =
  async (authDirectiveAST, parent, args, context, info) => {
    expect(authDirectiveAST).type.toBe<any>()
    expect(parent).type.toBe<{}>()
    expect(args).type.toBe<{}>()
    expect(context).type.toBe<CustomContext>()
    expect(info).type.toBe<GraphQLResolveInfo>()
    expect(context?.auth?.identity).type.toBe<string | undefined>()
    return true
  }

app.register(mercuriusAuth, {
  authDirective: 'auth',
  authContext,
  applyPolicy
})

app.register(mercuriusAuth, {
  applyPolicy,
  authContext,
  authDirective: 'auth',
  mode: 'directive'
})

// External policy for fields only
app.register(mercuriusAuth, {
  async applyPolicy (policy: string, parent, args, context, info) {
    expect(policy).type.toBe<string>()
    expect(parent).type.toBe<any>()
    expect(args).type.toBe<any>()
    expect(context).type.toBe<MercuriusContext>()
    expect(info).type.toBe<GraphQLResolveInfo>()
    expect(context.auth).type.toBe<MercuriusAuthContext | undefined>()
    return true
  },
  authContext,
  mode: 'external',
  policy: {
    Message: {
      message: 'user'
    },
    Query: {
      messages: 'user'
    }
  }
})

// External policy for field and types
app.register(mercuriusAuth, {
  async applyPolicy (policy: string, parent, args, context, info) {
    expect(policy).type.toBe<string>()
    expect(parent).type.toBe<any>()
    expect(args).type.toBe<any>()
    expect(context).type.toBe<MercuriusContext>()
    expect(info).type.toBe<GraphQLResolveInfo>()
    expect(context.auth).type.toBe<MercuriusAuthContext | undefined>()
    return true
  },
  authContext,
  mode: 'external',
  policy: {
    Message: {
      __typePolicy: 'user',
      message: 'admin'
    },
    Query: {
      messages: 'user'
    }
  }
})

// External Policy with a custom Policy type
interface CustomPolicy {
  requires: string[]
}

const externalPolicyOptions: MercuriusAuthOptions<CustomParent, CustomArgs, CustomContext, CustomPolicy> = {
  filterSchema: true,
  async applyPolicy (policy, parent, args, context, info) {
    expect(policy).type.toBe<CustomPolicy>()
    expect(parent).type.toBe<CustomParent>()
    expect(args).type.toBe<CustomArgs>()
    expect(context).type.toBe<CustomContext>()
    expect(info).type.toBe<GraphQLResolveInfo>()
    expect(context?.auth?.identity).type.toBe<string | undefined>()
    return true
  },
  authContext (context) {
    expect(context).type.toBe<CustomContext>()
    return { identity: context.reply.request.headers['x-auth'] }
  },
  mode: 'external',
  policy: {
    Message: {
      __typePolicy: 'user',
      message: 'admin'
    },
    Query: {
      messages: 'user'
    }
  }
}

app.register(mercuriusAuth, externalPolicyOptions)

// COMPOSED POLICIES
interface ScopeCheck {
  scope: string
}

// 1. The core combinator
expect(compose<string[]>([scopes => scopes.includes('admin')])).type.toBe<(value: string[]) => Promise<boolean>>()
expect(compose<string[]>([async scopes => scopes.includes('admin')], 'and')).type.toBe<(value: string[]) => Promise<boolean>>()
expect(compose<string[]>([scopes => scopes.includes('admin')], 'or', 'first')).type.toBe<(value: string[]) => Promise<boolean>>()
expect(compose([context => typeof context.auth !== 'undefined'])).type.toBe<(value: MercuriusContext) => Promise<boolean>>()

// 2. Directive mode: the plugin builds the applyPolicy from its own authDirective
app.register(mercuriusAuth, {
  authDirective: 'auth',
  filterSchema: true,
  composedPolicy: {
    defaultRelation: 'or',
    run: 'all',
    parseCheck (node) {
      expect(node).type.toBe<ValueNode>()
      return { scope: 'admin' }
    },
    evaluate (check, parent, args, context, info) {
      expect(check).type.toBe<any>()
      expect(context).type.toBe<MercuriusContext>()
      expect(info).type.toBe<GraphQLResolveInfo>()
      return true
    },
    onDeny (context, info) {
      expect(context).type.toBe<MercuriusContext>()
      expect(info).type.toBe<GraphQLResolveInfo>()
      return new Error('denied')
    }
  }
})

// Typed checks, parent and context
const directiveOptions: MercuriusAuthComposedDirectiveOptions<CustomParent, CustomArgs, CustomContext, ScopeCheck> = {
  authDirective: 'auth',
  composedPolicy: {
    parseCheck: () => ({ scope: 'admin' }),
    evaluate (check, parent, args, context, info) {
      expect(check).type.toBe<ScopeCheck>()
      expect(parent).type.toBe<CustomParent>()
      expect(args).type.toBe<CustomArgs>()
      expect(context).type.toBe<CustomContext>()
      expect(info).type.toBe<GraphQLResolveInfo>()
      return context.auth?.identity === check.scope ? true : new Error('forbidden')
    }
  }
}

app.register(mercuriusAuth, directiveOptions)

// The plugin builds the applyPolicy: it cannot be passed as well
expect(mercuriusAuth).type.not.toBeCallableWith(app, {
  authDirective: 'auth',
  applyPolicy: async () => true,
  composedPolicy: { parseCheck: () => ({}), evaluate: () => true }
})

// Each mode reads the checks with its own hook
expect(mercuriusAuth).type.not.toBeCallableWith(app, {
  authDirective: 'auth',
  composedPolicy: { validate: () => {}, evaluate: () => true }
})

// 3. External mode
const externalOptions: MercuriusAuthComposedExternalPolicyOptions<CustomParent, CustomArgs, CustomContext, ScopeCheck> = {
  mode: 'external',
  policy: {
    Query: {
      messages: { checks: [{ scope: 'admin' }], relation: 'and' }
    }
  },
  composedPolicy: {
    validate (check) {
      expect(check).type.toBe<ScopeCheck>()
    },
    evaluate (check, parent, args, context) {
      expect(check).type.toBe<ScopeCheck>()
      expect(context).type.toBe<CustomContext>()
      return true
    },
    async onDeny (context, info) {
      expect(context).type.toBe<CustomContext>()
      expect(info).type.toBe<GraphQLResolveInfo>()
      return new Error('denied')
    }
  }
}

app.register(mercuriusAuth, externalOptions)

expect(mercuriusAuth).type.not.toBeCallableWith(app, {
  mode: 'external',
  composedPolicy: { evaluate: () => true, onDeny: async () => 'denied' }
})

// validate runs when the plugin registers, and must be synchronous
expect(mercuriusAuth).type.not.toBeCallableWith(app, {
  mode: 'external',
  composedPolicy: { evaluate: () => true, validate: async () => {} }
})

app.register(mercuriusAuth, {
  mode: 'external',
  composedPolicy: {
    evaluate: () => true,
    validate: (check: ScopeCheck) => typeof check.scope === 'string' ? true : new Error('each check requires a scope')
  }
})

const composedPolicy: ComposedPolicy<ScopeCheck> = {
  checks: [{ scope: 'admin' }],
  relation: 'and'
}

expect(composedPolicy.relation).type.toBe<AuthRelation | null | undefined>()

// 4. The check type
const scopeCheck: AuthCheck<string[]> = scopes => scopes.includes('admin')
expect(scopeCheck).type.toBe<AuthCheck<string[]>>()

// 5. SDL generation
expect(composeDirectiveSdl()).type.toBe<string>()
expect(composeDirectiveSdl('auth', 'scope: String!')).type.toBe<string>()
