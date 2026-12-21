import { FastifyPluginAsync } from 'fastify'
import { DirectiveNode, GraphQLResolveInfo, ValueNode } from 'graphql'
import { MercuriusContext } from 'mercurius'

// The types below are declared as a namespace merged with the callable declaration
// of the plugin, which is how a CommonJS module is described to TypeScript. The two
// halves of that merge reference each other by design, so the two rules that read it
// as an accident are turned off for this file.
/* eslint-disable no-use-before-define, no-redeclare */

type MercuriusAuthPlugin = FastifyPluginAsync<mercuriusAuth.MercuriusAuthOptions>

declare namespace mercuriusAuth {
  /**
   * The auth policy definitions used to protect the type and fields within the GraphQL Object type.
   */
  export interface MercuriusAuthTypePolicy extends Record<string, any> {
    /**
     * Define the auth policy for the associated GraphQL type.
     */
    __typePolicy?: any;
  }

  /**
   * The auth policy definitions used to protect the types and fields within a GraphQL schema.
   */
  export type MercuriusAuthPolicy = Record<string, MercuriusAuthTypePolicy>

  /**
   * The mode of operation for Mercurius Auth (default: 'directive').
   */
  export type MercuriusAuthMode = 'directive' | 'external'

  /**
   * The policy promise to run when an auth directive protected field is selected by the query.
   * This must return true in order to pass the check and allow access to the protected field.
   */
  export type ApplyPolicyHandler<TParent=any, TArgs=any, TContext=MercuriusContext, TPolicy=any> = (
    policy: TPolicy,
    parent: TParent,
    args: TArgs,
    context: TContext,
    info: GraphQLResolveInfo
  ) => Promise<boolean | Error>;

  /** Assigns the returned data to `MercuriusContext.auth` for use in the `applyPolicy` function. */
  export type AuthContextHandler<TContext=MercuriusContext> = (context: TContext) => object | Promise<object>;

  export interface MercuriusAuthBaseOptions<TParent=any, TArgs=any, TContext=MercuriusContext, TPolicy=any> {
    /**
     * The policy promise to run when a protected field is selected by the query.
     * This must return true in order to pass the check and allow access to the protected field.
     */
    applyPolicy: ApplyPolicyHandler<TParent, TArgs, TContext, TPolicy>
    /**
     * Use either `applyPolicy` or `composedPolicy`.
     */
    composedPolicy?: never;
    /**
     * Assigns the returned data to `MercuriusContext.auth` for use in the `applyPolicy` function.
     */
    authContext?: AuthContextHandler<TContext>;
    /**
     * The mode of operation for Mercurius Auth (default: `'directive'`).
     */
    mode?: MercuriusAuthMode;
  }

  export interface MercuriusAuthDirectiveOptions<TParent=any, TArgs=any, TContext=MercuriusContext, TPolicy=DirectiveNode> extends MercuriusAuthBaseOptions<TParent, TArgs, TContext, TPolicy> {
    /**
     * The Directive mode of operation for Mercurius Auth.
     */
    mode?: 'directive';
    /**
     * The name of the directive that the Mercurius auth plugin will look for within the GraphQL schema in order to identify protected fields. For example, for directive definition `directive @auth on OBJECT | FIELD_DEFINITION`, the corresponding name would be auth.
     */
    authDirective: string;
    /**
     * When set to true, the plugin will automatically filter the output Schema during Introspection queries if the applyPolicy function is not satisfated.
     */
    filterSchema?: boolean;
    /**
     * Output Policy Errors
     */
    outputPolicyErrors?: {
      /**
       * If this is set any 'string' type would be replaced with the returned string value either static or from a function.
       */
      valueOverride?: ((input: string) => string) | string;
    }
  }

  export interface MercuriusAuthExternalPolicyOptions<TParent=any, TArgs=any, TContext=MercuriusContext, TPolicy=any> extends MercuriusAuthBaseOptions<TParent, TArgs, TContext, TPolicy> {
    /**
     * The External Policy mode of operation for Mercurius Auth.
     */
    mode: 'external';
    /**
     * The auth policy definitions used to protect the types and fields within a GraphQL schema.
     */
    policy?: MercuriusAuthPolicy;
    /**
     * When set to true, the plugin will automatically filter the output Schema during Introspection queries if the applyPolicy function is not satisfated.
     */
    filterSchema?: boolean;
  }

  /**
   * Directive mode with a composed policy: the plugin builds the `applyPolicy` from
   * `composedPolicy`, reading the checks from its own `authDirective`.
   */
  export interface MercuriusAuthComposedDirectiveOptions<TParent=any, TArgs=any, TContext=MercuriusContext, TCheck=any> extends Omit<MercuriusAuthDirectiveOptions<TParent, TArgs, TContext>, 'applyPolicy' | 'composedPolicy'> {
    applyPolicy?: never;
    /**
     * The checks of the auth directive, composed with an AND/OR relation.
     */
    composedPolicy: ComposedDirectivePolicyOptions<TCheck, TParent, TArgs, TContext>;
  }

  /**
   * External Policy mode with a composed policy: the plugin builds the `applyPolicy`
   * from `composedPolicy`, reading the checks from its own `policy` values.
   */
  export interface MercuriusAuthComposedExternalPolicyOptions<TParent=any, TArgs=any, TContext=MercuriusContext, TCheck=any> extends Omit<MercuriusAuthExternalPolicyOptions<TParent, TArgs, TContext>, 'applyPolicy' | 'composedPolicy'> {
    applyPolicy?: never;
    /**
     * The checks of the policy values, composed with an AND/OR relation.
     */
    composedPolicy: ComposedExternalPolicyOptions<TCheck, TParent, TArgs, TContext>;
  }

  export type MercuriusAuthOptions<TParent=any, TArgs=any, TContext=MercuriusContext, TPolicy=any> =
    | MercuriusAuthDirectiveOptions<TParent, TArgs, TContext, TPolicy>
    | MercuriusAuthExternalPolicyOptions<TParent, TArgs, TContext, TPolicy>
    | MercuriusAuthComposedDirectiveOptions<TParent, TArgs, TContext>
    | MercuriusAuthComposedExternalPolicyOptions<TParent, TArgs, TContext>

  export interface MercuriusAuthContext extends Record<string, any> {}

  /**
   * How a list of auth checks combines: `'or'` grants when any check passes,
   * `'and'` only when every check passes.
   */
  export type AuthRelation = 'and' | 'or'

  /**
   * How many checks of a policy run: `'first'` stops at the first check that decides
   * the outcome, `'all'` evaluates every check.
   */
  export type AuthRun = 'all' | 'first'

  /**
   * A single auth check for `compose`: a predicate over the value it is given.
   */
  export type AuthCheck<TValue=MercuriusContext> = (value: TValue) => boolean | Error | Promise<boolean | Error>

  /**
   * Compose auth checks into a single check combined by `relation` (default: `'or'`)
   * and evaluated according to `run` (default: `'first'`). An empty list of checks
   * denies, and any relation that is not exactly `'or'` combines as AND, so
   * composition can never fail open. Compositions nest.
   */
  export function compose<TValue=MercuriusContext>(
    checks: ReadonlyArray<AuthCheck<TValue>>,
    relation?: AuthRelation,
    run?: AuthRun
  ): (value: TValue) => Promise<boolean>

  /**
   * The hooks shared by both composed policy modes: how one check is judged, and what
   * happens around it.
   */
  export interface ComposedPolicyOptions<TCheck=any, TParent=any, TArgs=any, TContext=MercuriusContext> {
    /**
     * Judge one check of a protected field. It receives the check and the arguments
     * `applyPolicy` receives, so a check can be about the caller (`context.auth`, as
     * `authContext` sets it) or about the record (`parent`). The check passes only
     * when it returns exactly `true`; throwing or returning an `Error` fails it, and
     * that error becomes the field's error if the policy denies.
     */
    evaluate: (check: TCheck, parent: TParent, args: TArgs, context: TContext, info: GraphQLResolveInfo) => boolean | Error | Promise<boolean | Error>;
    /**
     * The error returned when the composition denies; it may be async. When omitted,
     * the plugin raises `MER_AUTH_ERR_FAILED_POLICY_CHECK`. It must return (or resolve
     * to) an `Error`: anything else denies the field with `MER_AUTH_ERR_INVALID_POLICY`,
     * because a truthy non-`Error` would be read as a grant.
     */
    onDeny?: (context: TContext, info: GraphQLResolveInfo) => Error | Promise<Error>;
    /**
     * The relation applied when a policy does not specify one, or specifies `null`
     * (default: `'or'`).
     */
    defaultRelation?: AuthRelation;
    /**
     * How many checks of a policy run (default: `'first'`): `'first'` evaluates them
     * in order and stops at the first check that decides the outcome, `'all'`
     * evaluates every check concurrently.
     */
    run?: AuthRun;
  }

  /**
   * The composed policy of a `directive` mode registration. The plugin reads the
   * checks from its own `authDirective`, which the schema must define with
   * `composeDirectiveSdl`.
   */
  export interface ComposedDirectivePolicyOptions<TCheck=any, TParent=any, TArgs=any, TContext=MercuriusContext> extends ComposedPolicyOptions<TCheck, TParent, TArgs, TContext> {
    /**
     * Parse one element of the directive's `checks` list into a check. It runs when
     * the plugin registers: throw, or return an `Error`, to reject a malformed check,
     * and the plugin refuses to register. It must be synchronous.
     */
    parseCheck: (node: ValueNode) => TCheck;
    validate?: never;
  }

  /**
   * The composed policy of an `external` mode registration. The plugin reads the
   * checks from its own `policy` values.
   */
  export interface ComposedExternalPolicyOptions<TCheck=any, TParent=any, TArgs=any, TContext=MercuriusContext> extends ComposedPolicyOptions<TCheck, TParent, TArgs, TContext> {
    /**
     * Validate one check of a policy value. It runs when the plugin registers: throw,
     * or return `false` or an `Error`, to reject a check, and the plugin refuses to
     * register. When omitted, checks are evaluated as supplied. It must be
     * synchronous.
     */
    validate?: (check: TCheck) => void | boolean | Error;
    parseCheck?: never;
  }

  /**
   * An `external` mode policy value holding the checks to compose.
   */
  export interface ComposedPolicy<TCheck=any> {
    checks: ReadonlyArray<TCheck>;
    relation?: AuthRelation | null;
  }

  /**
   * Build the SDL defining a composed auth directive: the `<Name>Relation` enum, the
   * `<Name>Check` input, and the repeatable `@<name>(checks, relation)` directive.
   */
  export function composeDirectiveSdl(authDirective?: string, checkInput?: string): string

  /** Mercurius Auth is a plugin for `mercurius` that adds configurable Authentication and Authorization support. */
  export const mercuriusAuth: MercuriusAuthPlugin

  export { mercuriusAuth as default }
}

/**
 * Mercurius Auth is a plugin for `mercurius` that adds configurable Authentication
 * and Authorization support.
 *
 * The package is CommonJS, so the types are declared with `export =`: `require`, a
 * default import and a namespace import all resolve to the plugin itself, with no
 * `.default` indirection under the `node16`/`nodenext` module modes.
 */
declare function mercuriusAuth (...params: Parameters<MercuriusAuthPlugin>): ReturnType<MercuriusAuthPlugin>

declare module 'mercurius' {
  export interface MercuriusContext {
    auth?: mercuriusAuth.MercuriusAuthContext
  }
}

export = mercuriusAuth
