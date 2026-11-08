'use strict'

const {
  kApplyPolicy,
  kAuthContext,
  kCheckPolicy,
  kAuthDirective,
  kGetAuthDirectiveAST,
  kMakeProtectedResolver,
  kMakeProtectedResolverReplace,
  kMode,
  kPolicy,
  kBuildPolicy,
  kRegisterTypeAuthHandlers,
  kSetTypePolicy,
  kSetFieldPolicy,
  kWrapFieldResolver,
  kWrapFieldResolverReplace
} = require('./symbols')
const { isInterfaceType } = require('graphql')
const { MER_AUTH_ERR_FAILED_POLICY_CHECK, MER_AUTH_ERR_INVALID_POLICY, MER_AUTH_ERR_USAGE_ERROR } = require('./errors')

class Auth {
  constructor ({ applyPolicy, authContext, authDirective, mode, policy }) {
    this[kApplyPolicy] = applyPolicy
    this[kAuthContext] = authContext
    this[kAuthDirective] = authDirective
    this[kMode] = mode
    this[kPolicy] = policy
  }

  [kGetAuthDirectiveAST] (astNode) {
    if (Array.isArray(astNode.directives) && astNode.directives.length > 0) {
      const authDirective = astNode.directives.filter(directive => directive.name.value === this[kAuthDirective])
      if (authDirective.length > 0) {
        return authDirective
      }
    }
    return null
  }

  [kMakeProtectedResolver] (policy, resolverFn) {
    return async (parent, args, context, info) => {
      // Adding support for returned errors to match graphql-js resolver handling
      const result = await this[kApplyPolicy](policy, parent, args, context, info)
      if (result instanceof Error) {
        throw result
      }
      if (!result) {
        throw new MER_AUTH_ERR_FAILED_POLICY_CHECK(info.fieldName)
      }
      return resolverFn(parent, args, context, info)
    }
  }

  [kMakeProtectedResolverReplace] (policy, resolverFn, valueOverride) {
    return async (parent, args, context, info) => {
      // Adding support for returned errors to match graphql-js resolver handling
      const result = await this[kApplyPolicy](policy, parent, args, context, info)
      if (result instanceof Error) {
        throw result
      }
      if (!result) {
        const replacementValue = typeof valueOverride === 'function' ? valueOverride(parent[info.fieldName]) : valueOverride
        if (typeof replacementValue !== 'string' && replacementValue !== null) {
          throw new MER_AUTH_ERR_FAILED_POLICY_CHECK('Replacement must be a valid string.')
        }
        parent = {
          ...parent,
          [info.fieldName]: replacementValue
        }
      }
      return resolverFn(parent, args, context, info)
    }
  }

  [kSetTypePolicy] (policy, typeName, typePolicy) {
    // This is never going to be defined because it is always the first check for a type
    policy[typeName] = { __typePolicy: typePolicy }
    return policy
  }

  [kSetFieldPolicy] (policy, typeName, fieldName, fieldPolicy) {
    const typePolicy = policy[typeName]
    if (typeof typePolicy === 'object') {
      typePolicy[fieldName] = fieldPolicy
    } else {
      policy[typeName] = {
        [fieldName]: fieldPolicy
      }
    }
    return policy
  }

  [kWrapFieldResolver] (schemaTypeField, fieldPolicy) {
    // Overwrite field resolver
    const fieldName = schemaTypeField.name
    if (typeof schemaTypeField.resolve === 'function') {
      const originalFieldResolver = schemaTypeField.resolve
      schemaTypeField.resolve = this[kMakeProtectedResolver](fieldPolicy, originalFieldResolver)
    } else {
      schemaTypeField.resolve = this[kMakeProtectedResolver](fieldPolicy, (parent) => parent[fieldName])
    }
  }

  [kWrapFieldResolverReplace] (schemaTypeField, fieldPolicy, fieldReplace) {
    // Overwrite field resolver
    const fieldName = schemaTypeField.name
    if (typeof schemaTypeField.resolve === 'function') {
      throw new MER_AUTH_ERR_USAGE_ERROR('Replacement can not happen on a resolver. Only a field.')
    } else {
      schemaTypeField.resolve = this[kMakeProtectedResolverReplace](fieldPolicy, (parent) => parent[fieldName], fieldReplace)
    }
  }

  [kBuildPolicy] (graphQLSchema) {
    const policy = {}
    const schemaTypeMap = graphQLSchema.getTypeMap()
    for (const schemaType of Object.values(schemaTypeMap)) {
      // Handle directive on type
      if (typeof schemaType.astNode !== 'undefined') {
        const authDirectiveASTForType = this[kGetAuthDirectiveAST](schemaType.astNode)
        if (authDirectiveASTForType !== null) {
          this[kSetTypePolicy](policy, schemaType.name, authDirectiveASTForType)
        }
      }
      if (typeof schemaType.getFields === 'function') {
        for (const field of Object.values(schemaType.getFields())) {
          if (typeof field.astNode !== 'undefined') {
            // Override resolvers on protected fields
            const authDirectiveASTForField = this[kGetAuthDirectiveAST](field.astNode)
            if (authDirectiveASTForField !== null) {
              this[kSetFieldPolicy](policy, schemaType.name, field.name, authDirectiveASTForField)
            }
          }
        }
      }
    }
    return policy
  }

  getPolicy (graphQLSchema) {
    if (this[kMode] === 'external') {
      return this[kPolicy] || {}
    }
    return this[kBuildPolicy](graphQLSchema)
  }

  registerAuthHandlers (graphQLSchema, policy, opts) {
    for (const [typeName, typePolicy] of Object.entries(policy)) {
      const schemaType = graphQLSchema.getType(typeName)
      if (isInterfaceType(schemaType)) {
        // graphql-js always resolves a field on the concrete object type and never calls
        // the resolver of an interface field, so the policies of an interface are applied
        // to the matching fields of every object type that implements it.
        const interfaceFieldNames = Object.keys(schemaType.getFields())
        for (const objectType of graphQLSchema.getPossibleTypes(schemaType)) {
          this[kRegisterTypeAuthHandlers](objectType, typePolicy, opts, interfaceFieldNames)
        }
      } else if (typeof schemaType !== 'undefined' && typeof schemaType.getFields === 'function') {
        this[kRegisterTypeAuthHandlers](schemaType, typePolicy, opts)
      }
    }
  }

  [kRegisterTypeAuthHandlers] (schemaType, typePolicy, opts, interfaceFieldNames) {
    for (let [fieldName, fieldPolicies] of Object.entries(typePolicy)) {
      // this branch of code handles both internal and external policies registration
      if (!Array.isArray(fieldPolicies)) {
        fieldPolicies = [fieldPolicies]
      }

      for (const fieldPolicy of fieldPolicies) {
        if (fieldName === '__typePolicy') {
          if (typeof interfaceFieldNames !== 'undefined') {
            // Wrap the fields that the protected interface declares
            const schemaTypeFields = schemaType.getFields()
            for (const interfaceFieldName of interfaceFieldNames) {
              this[kWrapFieldResolver](schemaTypeFields[interfaceFieldName], fieldPolicy)
            }
          } else if (typeof schemaType.resolveReference === 'function') {
            // If type is a reference resolver, we wrap this function
            const originalResolveReference = schemaType.resolveReference
            schemaType.resolveReference = this[kMakeProtectedResolver](fieldPolicy, originalResolveReference)
          } else {
            // Wrap each field for a protected schema type
            for (const schemaTypeField of Object.values(schemaType.getFields())) {
              this[kWrapFieldResolver](schemaTypeField, fieldPolicy)
            }
          }
        } else {
          const schemaTypeField = schemaType.getFields()[fieldName]
          if (typeof schemaTypeField !== 'undefined') {
            if (typeof opts !== 'undefined' && !opts.enabled) {
              const { valueOverride = null } = opts
              // Need to open a PR for GraphQL to check for a string type.
              // It does not exist which is very odd.
              // -- Shane
              if ((schemaTypeField.type.name !== 'String' && schemaTypeField.type.ofType.name !== 'String') && valueOverride !== null) {
                throw new MER_AUTH_ERR_FAILED_POLICY_CHECK('You can not do a replacement on a GraphQL scalar type that is not a String')
              }
              this[kWrapFieldResolverReplace](schemaTypeField, fieldPolicy, valueOverride)
            } else {
              this[kWrapFieldResolver](schemaTypeField, fieldPolicy)
            }
          }
        }
      }
    }
  }

  // Resolve every policy the way the first request to reach it would, and report
  // each one that cannot be evaluated, all in one error, instead of erroring on
  // every request to its field. A policy is named by its type and field, and by its
  // position when a field or type has several of them.
  checkPolicies (policy) {
    const checkPolicy = this[kApplyPolicy][kCheckPolicy]
    const external = this[kMode] === 'external'
    const failures = []
    for (const [typeName, typePolicy] of Object.entries(policy)) {
      for (const [fieldName, fieldPolicy] of Object.entries(typePolicy)) {
        const fieldPolicies = Array.isArray(fieldPolicy) ? fieldPolicy : [fieldPolicy]
        fieldPolicies.forEach((value, index) => {
          const reason = checkPolicy(value)
          if (reason === undefined) {
            return
          }
          let coordinate = fieldName === '__typePolicy' ? typeName : `${typeName}.${fieldName}`
          if (fieldPolicies.length > 1) {
            coordinate += ` (${external ? 'policy' : `@${this[kAuthDirective]}`} #${index + 1})`
          }
          failures.push(`${coordinate}: ${reason}`)
        })
      }
    }
    if (failures.length > 0) {
      throw new MER_AUTH_ERR_INVALID_POLICY(external ? 'opts.policy' : 'the schema', failures.join('; '))
    }
  }

  async authContextHook (_schema, _document, context) {
    const auth = await this[kAuthContext](context)
    const authMerge = Object.assign({}, context.auth, auth)
    Object.assign(context, { auth: authMerge })
  }
}

module.exports = Auth
