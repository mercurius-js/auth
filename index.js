'use strict'

const fp = require('fastify-plugin')
const Auth = require('./lib/auth')
const { validateOpts } = require('./lib/validation')
const filterSchema = require('./lib/filter-schema')
const { compose } = require('./lib/compose')
const { createComposedPolicy, composeDirectiveSdl } = require('./lib/composed-policy')
const { MER_AUTH_ERR_INVALID_OPTS } = require('./lib/errors')

const plugin = fp(
  async function (app, opts) {
    validateOpts(opts)

    // With `composedPolicy`, the plugin builds the `applyPolicy` itself, from its own
    // mode and directive, and resolves every policy once: when it registers, and
    // whenever a gateway replaces its schema.
    const composed = typeof opts.composedPolicy === 'undefined' ? undefined : createComposedPolicy(opts)
    const options = composed === undefined ? opts : { ...opts, applyPolicy: composed.applyPolicy }

    // Start auth and register hooks
    const auth = new Auth(options)

    // A gateway's schema can lack the composed directive while the service defining
    // it is down, so the plugin does not require it there.
    const policyFor = (schema, strict) => {
      const policy = auth.getPolicy(schema)
      return composed === undefined
        ? policy
        : composed.resolvePolicy(schema, policy, { strict, requireDirective: strict && !app.graphqlGateway, log: app.log })
    }

    // A directive the schema does not define cannot protect anything, so a misspelt
    // `authDirective` would leave every field public. A gateway's schema can lack it
    // while the service defining it is down, so a gateway only logs a warning.
    if (composed === undefined && opts.mode !== 'external' && typeof app.graphql.schema.getDirective(opts.authDirective) === 'undefined') {
      const message = `the schema must define the @${opts.authDirective} directive named by opts.authDirective.`
      if (!app.graphqlGateway) {
        throw new MER_AUTH_ERR_INVALID_OPTS(message)
      }
      app.log.warn(`mercurius-auth: ${message}`)
    }

    // Get auth policy
    const authSchema = policyFor(app.graphql.schema, true)

    // Wrap resolvers with auth handlers
    auth.registerAuthHandlers(app.graphql.schema, authSchema, opts.outputPolicyErrors)

    // Add hook to regenerate the resolvers when the schema is refreshed
    if (app.graphqlGateway) {
      app.graphqlGateway.addHook('onGatewayReplaceSchema', async (instance, schema) => {
        const authSchema = policyFor(schema, false)
        auth.registerAuthHandlers(schema, authSchema, opts.outputPolicyErrors)
        if (opts.filterSchema === true) {
          filterSchema.updatePolicy(app, authSchema, options)
        }
      })
    }

    if (typeof opts.authContext !== 'undefined') {
      app.graphql.addHook('preExecution', auth.authContextHook.bind(auth))
    }

    if (opts.filterSchema === true) {
      filterSchema(app, authSchema, options)
    }
  },
  {
    name: 'mercurius-auth',
    fastify: '5.x',
    dependencies: ['mercurius']
  }
)

module.exports = plugin
// The plugin is also exposed as a named and a `default` export so that ESM and
// bundler consumers resolve the plugin itself, not the module namespace object.
module.exports.default = plugin
module.exports.mercuriusAuth = plugin
module.exports.compose = compose
module.exports.composeDirectiveSdl = composeDirectiveSdl
