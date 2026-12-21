'use strict'

const {
  kApplyPolicy,
  kAuthContext,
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
const { MER_AUTH_ERR_FAILED_POLICY_CHECK, MER_AUTH_ERR_USAGE_ERROR } = require('./errors')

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
      // Handle directive on type, on its definition and on every `extend type` of it
      const typeNodes = [schemaType.astNode, ...schemaType.extensionASTNodes]
      const authDirectiveASTForType = typeNodes
        .flatMap(typeNode => (typeNode && this[kGetAuthDirectiveAST](typeNode)) || [])
      if (authDirectiveASTForType.length > 0) {
        this[kSetTypePolicy](policy, schemaType.name, authDirectiveASTForType)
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
          } else {
            if (typeof schemaType.resolveReference === 'function') {
              // A federation entity is also resolved through `_entities`, by its
              // reference resolver, which is protected as well
              const originalResolveReference = schemaType.resolveReference
              schemaType.resolveReference = this[kMakeProtectedResolver](fieldPolicy, originalResolveReference)
            }
            // Wrap each field for a protected schema type, however the type is reached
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
              if ((schemaTypeField.type.name !== 'String' && schemaTypeField.type.ofType?.name !== 'String') && valueOverride !== null) {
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

  async authContextHook (_schema, _document, context) {
    const auth = await this[kAuthContext](context)
    const authMerge = Object.assign({}, context.auth, auth)
    Object.assign(context, { auth: authMerge })
  }
}

module.exports = Auth
