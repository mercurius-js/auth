'use strict'

const { MER_AUTH_ERR_INVALID_OPTS } = require('./errors')

function validateOpts (opts) {
  // Mandatory: an `applyPolicy`, or a `composedPolicy` the plugin builds one from
  if (typeof opts.composedPolicy !== 'undefined') {
    if (typeof opts.applyPolicy !== 'undefined') {
      throw new MER_AUTH_ERR_INVALID_OPTS('opts.applyPolicy and opts.composedPolicy cannot be used together.')
    }
    validateComposedPolicyOpts(opts.composedPolicy, opts.mode === 'external' ? 'external' : 'directive')
  } else if (typeof opts.applyPolicy !== 'function') {
    throw new MER_AUTH_ERR_INVALID_OPTS('opts.applyPolicy must be a function.')
  }

  // Optional
  if (typeof opts.mode !== 'undefined' && typeof opts.mode !== 'string') {
    throw new MER_AUTH_ERR_INVALID_OPTS('opts.mode must be a string.')
  }

  // External policy mode
  if (opts.mode === 'external') {
    if (typeof opts.policy !== 'undefined') {
      if (typeof opts.policy !== 'object' || opts.policy === null) {
        throw new MER_AUTH_ERR_INVALID_OPTS('opts.policy must be an object.')
      }

      for (const [typeName, typePolicy] of Object.entries(opts.policy)) {
        if (typeof typePolicy !== 'object' || typePolicy === null) {
          throw new MER_AUTH_ERR_INVALID_OPTS(`opts.policy.${typeName} must be an object.`)
        }
      }
    }

    // Default mode
  } else {
    // Mandatory
    if (typeof opts.authDirective !== 'string') {
      throw new MER_AUTH_ERR_INVALID_OPTS('opts.authDirective must be a string.')
    }
    // Optional
    if (typeof opts.authContext !== 'undefined' && typeof opts.authContext !== 'function') {
      throw new MER_AUTH_ERR_INVALID_OPTS('opts.authContext must be a function.')
    }
    // Optional
    if (typeof opts.outputPolicyErrors !== 'undefined' && typeof opts.outputPolicyErrors.enabled === 'boolean' && !opts.outputPolicyErrors.enabled) {
      // Value Override Check
      if (typeof opts.outputPolicyErrors.valueOverride !== 'undefined') {
        if (typeof opts.outputPolicyErrors.valueOverride !== 'string' && typeof opts.outputPolicyErrors.valueOverride !== 'function') {
          throw new MER_AUTH_ERR_INVALID_OPTS('opts.outputPolicyErrors.valueOverride must be either a string or a function that returns a string.')
        }
      }
    } else if (typeof opts.outputPolicyErrors !== 'undefined' && typeof opts.outputPolicyErrors.enabled !== 'boolean') {
      throw new MER_AUTH_ERR_INVALID_OPTS('opts.outputPolicyErrors.enabled must be a boolean')
    } else if (typeof opts.outputPolicyErrors !== 'undefined' && opts.outputPolicyErrors.enabled) {
      throw new MER_AUTH_ERR_INVALID_OPTS('opts.outputPolicyErrors.enabled must be set to false if your a doing a replacement.')
    }
  }
}

// The hooks of a composed policy. Each mode reads its checks with its own hook, so
// the other mode's hook is refused rather than silently ignored: a `validate` passed
// in directive mode would otherwise look like validation that never runs.
function validateComposedPolicyOpts (composed, mode) {
  if (typeof composed !== 'object' || composed === null) {
    throw new MER_AUTH_ERR_INVALID_OPTS('opts.composedPolicy must be an object.')
  }

  // Mandatory
  if (typeof composed.evaluate !== 'function') {
    throw new MER_AUTH_ERR_INVALID_OPTS('opts.composedPolicy.evaluate must be a function.')
  }

  // Optional
  if (typeof composed.onDeny !== 'undefined' && typeof composed.onDeny !== 'function') {
    throw new MER_AUTH_ERR_INVALID_OPTS('opts.composedPolicy.onDeny must be a function.')
  }
  if (typeof composed.defaultRelation !== 'undefined' && composed.defaultRelation !== 'and' && composed.defaultRelation !== 'or') {
    throw new MER_AUTH_ERR_INVALID_OPTS("opts.composedPolicy.defaultRelation must be either 'and' or 'or'.")
  }
  if (typeof composed.run !== 'undefined' && composed.run !== 'all' && composed.run !== 'first') {
    throw new MER_AUTH_ERR_INVALID_OPTS("opts.composedPolicy.run must be either 'all' or 'first'.")
  }

  if (mode === 'external') {
    if (typeof composed.validate !== 'undefined' && typeof composed.validate !== 'function') {
      throw new MER_AUTH_ERR_INVALID_OPTS('opts.composedPolicy.validate must be a function.')
    }
    if (typeof composed.parseCheck !== 'undefined') {
      throw new MER_AUTH_ERR_INVALID_OPTS('opts.composedPolicy.parseCheck is only used in directive mode: use validate in external mode.')
    }
  } else {
    if (typeof composed.parseCheck !== 'function') {
      throw new MER_AUTH_ERR_INVALID_OPTS('opts.composedPolicy.parseCheck must be a function.')
    }
    if (typeof composed.validate !== 'undefined') {
      throw new MER_AUTH_ERR_INVALID_OPTS('opts.composedPolicy.validate is only used in external mode: use parseCheck in directive mode.')
    }
  }
}

module.exports.validateOpts = validateOpts
