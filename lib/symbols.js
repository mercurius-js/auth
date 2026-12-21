'use strict'

module.exports = {
  kMode: Symbol('mode'),
  kPolicy: Symbol('policy'),
  kApplyPolicy: Symbol('apply policy'),
  kAuthContext: Symbol('auth context'),
  kAuthDirective: Symbol('auth directive'),
  kGetAuthDirectiveAST: Symbol('get auth directive ast'),
  kMakeProtectedResolver: Symbol('make protected resolver'),
  kMakeProtectedResolverReplace: Symbol('make protected resolver replace'),
  kBuildPolicy: Symbol('build policy'),
  kRegisterTypeAuthHandlers: Symbol('register type auth handlers'),
  kSetTypePolicy: Symbol('set type policy'),
  kSetFieldPolicy: Symbol('set field policy'),
  kWrapFieldResolver: Symbol('wrap field resolver'),
  kWrapFieldResolverReplace: Symbol('wrap field resolver replace'),
  kCheckPolicy: Symbol('check policy'),
  kRegisterInputAuthHandlers: Symbol('register input auth handlers'),
  kRefuseUnenforcedDirective: Symbol('refuse unenforced directive')
}
