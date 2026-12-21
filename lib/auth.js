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
  kWrapFieldResolverReplace,
  kCheckPolicy,
  kRegisterInputAuthHandlers,
  kRefuseUnenforcedDirective
} = require('./symbols')
const {
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType
} = require('graphql')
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

  async [kCheckPolicy] (policy, parent, args, context, info) {
    // Adding support for returned errors to match graphql-js resolver handling
    const result = await this[kApplyPolicy](policy, parent, args, context, info)
    if (result instanceof Error) {
      throw result
    }
    if (!result) {
      throw new MER_AUTH_ERR_FAILED_POLICY_CHECK(info.fieldName)
    }
  }

  [kMakeProtectedResolver] (policy, resolverFn) {
    return async (parent, args, context, info) => {
      await this[kCheckPolicy](policy, parent, args, context, info)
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
          // An input field has no arguments
          for (const argument of field.args ?? []) {
            this[kRefuseUnenforcedDirective](argument.astNode, `the argument ${schemaType.name}.${field.name}(${argument.name}:)`)
          }
        }
      }
      if (isEnumType(schemaType)) {
        for (const value of schemaType.getValues()) {
          this[kRefuseUnenforcedDirective](value.astNode, `the enum value ${schemaType.name}.${value.name}`)
        }
      }
    }
    return policy
  }

  // The plugin protects fields when they are resolved: a policy where no field can be
  // protected for it would never be checked, so it is refused rather than ignored.
  [kRefuseUnenforcedDirective] (astNode, location) {
    if (typeof astNode !== 'undefined' && this[kGetAuthDirectiveAST](astNode) !== null) {
      throw new MER_AUTH_ERR_USAGE_ERROR(`the @${this[kAuthDirective]} directive is not supported on ${location}: put it on the field, or on an input type or input field.`)
    }
  }

  getPolicy (graphQLSchema) {
    if (this[kMode] === 'external') {
      return this[kPolicy] || {}
    }
    return this[kBuildPolicy](graphQLSchema)
  }

  registerAuthHandlers (graphQLSchema, policy, opts) {
    const inputPolicies = {}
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
      } else if (isUnionType(schemaType)) {
        // A union declares no fields of its own: its policy protects every field that
        // returns it, which is also what the schema filter hides.
        if (typeof typePolicy.__typePolicy !== 'undefined') {
          for (const field of objectFields(graphQLSchema)) {
            if (getNamedType(field.type) === schemaType) {
              for (const fieldPolicy of asList(typePolicy.__typePolicy)) {
                this[kWrapFieldResolver](field, fieldPolicy)
              }
            }
          }
        }
      } else if (isInputObjectType(schemaType)) {
        inputPolicies[typeName] = typePolicy
      } else if (isEnumType(schemaType) || isScalarType(schemaType)) {
        throw new MER_AUTH_ERR_USAGE_ERROR(`an auth policy is not supported on the ${isEnumType(schemaType) ? 'enum' : 'scalar'} type ${typeName}: put it on the fields that return it.`)
      } else if (typeof schemaType !== 'undefined' && typeof schemaType.getFields === 'function') {
        this[kRegisterTypeAuthHandlers](schemaType, typePolicy, opts)
      }
    }
    this[kRegisterInputAuthHandlers](graphQLSchema, inputPolicies)
  }

  // An input type or input field is protected where a client sends it: each field that
  // takes it in an argument, at any depth, checks its policies when the argument's
  // value holds it. The value includes the defaults of the schema, so a protected
  // input field with a default value is always checked.
  [kRegisterInputAuthHandlers] (graphQLSchema, inputPolicies) {
    // The input types holding a protected input type, directly or through another one
    const protectedNames = new Set(Object.keys(inputPolicies))
    if (protectedNames.size === 0) {
      return
    }
    const inputTypes = Object.values(graphQLSchema.getTypeMap()).filter(isInputObjectType)
    let added = true
    while (added) {
      added = false
      for (const inputType of inputTypes) {
        if (!protectedNames.has(inputType.name) && Object.values(inputType.getFields()).some(field => protectedNames.has(getNamedType(field.type).name))) {
          protectedNames.add(inputType.name)
          added = true
        }
      }
    }

    for (const field of objectFields(graphQLSchema)) {
      const protectedArguments = field.args.filter(argument => protectedNames.has(getNamedType(argument.type).name))
      if (protectedArguments.length === 0) {
        continue
      }
      const fieldName = field.name
      const resolverFn = typeof field.resolve === 'function' ? field.resolve : (parent) => parent[fieldName]
      field.resolve = async (parent, args, context, info) => {
        const policies = new Set()
        for (const argument of protectedArguments) {
          collectInputPolicies(argument.type, args[argument.name], inputPolicies, policies)
        }
        for (const policy of policies) {
          await this[kCheckPolicy](policy, parent, args, context, info)
        }
        return resolverFn(parent, args, context, info)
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

const asList = value => Array.isArray(value) ? value : [value]

// The fields graphql-js resolves: those of the object types. An interface field is
// resolved on the object types that implement it.
function * objectFields (graphQLSchema) {
  for (const schemaType of Object.values(graphQLSchema.getTypeMap())) {
    if (isObjectType(schemaType) && !schemaType.name.startsWith('__')) {
      yield * Object.values(schemaType.getFields())
    }
  }
}

// Collect the policies of the protected input types and input fields that a value
// holds. A field set to null is sent too, and an update can clear a value with it.
function collectInputPolicies (type, value, inputPolicies, policies) {
  if (value === undefined) {
    return
  }
  if (isNonNullType(type)) {
    collectInputPolicies(type.ofType, value, inputPolicies, policies)
    return
  }
  if (isListType(type)) {
    // graphql-js coerces the value of a list argument to an array
    for (const item of value ?? []) {
      collectInputPolicies(type.ofType, item, inputPolicies, policies)
    }
    return
  }
  if (!isInputObjectType(type)) {
    return
  }
  const typePolicy = inputPolicies[type.name]
  if (typeof typePolicy?.__typePolicy !== 'undefined') {
    for (const policy of asList(typePolicy.__typePolicy)) {
      policies.add(policy)
    }
  }
  if (value === null) {
    return
  }
  for (const [fieldName, field] of Object.entries(type.getFields())) {
    if (value[fieldName] === undefined) {
      continue
    }
    if (typeof typePolicy?.[fieldName] !== 'undefined') {
      for (const policy of asList(typePolicy[fieldName])) {
        policies.add(policy)
      }
    }
    collectInputPolicies(field.type, value[fieldName], inputPolicies, policies)
  }
}

module.exports = Auth
