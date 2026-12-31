import Express from './express/index.js'
import Services from './services/index.js'
import _LiveQueries from './livequeries/index.js'
import _Operations from './operations/index.js'
import TransactionContract from './transaction/index.js'
import IndexesContract from './indexes/index.js'
import SessionInvalidationsContract from './sessionInvalidations/index.js'
import MetricsContract from './metrics/index.js'
import { createLimitedSessionsContract } from './limitedSessions/index.js'
import { createJobsContract } from './jobs/index.js'
import mintSessionTokens from './user/mintSessionTokens.js'
import refreshSessionTokens from './user/refreshSessionTokens.js'
import checkStepUpFreshness from './user/checkStepUpFreshness.js'
import confirmStepUp from './user/confirmStepUp.js'
import { wrapRouteDefine } from '../../lib/requestScope/wrapRouteDefinition.js'
import RequestScope from '../../lib/requestScope/index.js'
import CacheAside from '../../lib/cacheAside/index.js'
import { Domain } from '@servable/tools'
// import { Domain } from '../../../../tools/src/index.js'

const { Servable: BaseClass } = Domain

export default class Servable extends BaseClass {
  _process = null
  _express = null
  _schema = null
  _httpServer = null
  _servableConfig = null
  _config = {}
  _engine = null

  get Process() { return this._process }
  set Process(value) { this._process = value }

  // Per-request memo and batching, see lib/requestScope. Not retained beyond one request.
  get RequestScope() { return RequestScope }
  requestMemo(options) { return RequestScope.requestMemo(options) }
  createBatchLoader(options) { return RequestScope.createBatchLoader(options) }
  // Client-gone signal of the current request (undefined outside a request), see lib/requestScope.
  requestSignal() { return RequestScope.requestSignal() }
  isRequestAborted() { return RequestScope.isRequestAborted() }
  throwIfRequestAborted() { return RequestScope.throwIfRequestAborted() }

  // Cross-request fact cache in Redis, fixed TTL, fail-open, see lib/cacheAside. The app registers
  // its Redis client once at boot; without one, every call simply loads from the source.
  registerCacheClient(getClient, options) { return CacheAside.registerCacheClient(getClient, options) }
  cacheAside(options) { return CacheAside.cacheAside(options) }
  forgetCachedKey(key) { return CacheAside.forgetCachedKey(key) }

  get Services() { return this._services }
  set Services(value) { this._services = value }

  get LiveQueries() { return this._liveQueries }
  set LiveQueries(value) { this._liveQueries = value }

  get Operations() { return this._operations }
  set Operations(value) { this._operations = value }

  get Express() { return this._express }
  set Express(value) { this._express = value }

  get schema() { return this._schema }
  set schema(value) { this._schema = value }

  get Config() { return this._config }
  set Config(value) { this._config = value }

  get ServableConfig() { return this._servableConfig }
  set ServableConfig(value) { this._servableConfig = value }

  get engine() { return this._engine }
  set engine(value) { this._engine = value }

  constructor() {
    // Was `constructor(props) { super(props) ... }` - found via checkJs (lucide, PEAKUB DX
    // initiative): the base class's own constructor takes no parameter at all, and this
    // class's only real call site (`new ServableClass()` in launch/index.js) never passed one
    // either. Dropped rather than kept as a misleading no-op parameter.
    super()
    this.App = {}
  }

  async hydrate({ servableConfig, engine, app }) {
    await super.hydrate({ servableConfig, engine, app })
    this._servableConfig = servableConfig
    this._services = new Services()
    this._liveQueries = new _LiveQueries()
    // Operations' constructor takes no arguments (found via checkJs, lucide/PEAKUB DX
    // initiative) - servableConfig/engine were dead here, never read.
    this._operations = new _Operations()
    this._express = new Express()
    this._process = {}
    this.engine = engine
    this.App = await this._engine.adaptApp({ servableConfig })

    if (!this.App.Transaction) {
      this.App.Transaction = TransactionContract
    }

    // Same for Servable.App.Indexes: an engine that makes no index answers so, it never leaves the name undefined.
    if (!this.App.Indexes) {
      this.App.Indexes = IndexesContract
    }

    // Same for Servable.App.SessionInvalidations: an engine that reports none says so, and the session-user cache
    // (lib/sessionUserCache) then stays off.
    if (!this.App.SessionInvalidations) {
      this.App.SessionInvalidations = SessionInvalidationsContract
    }

    // Whether a limited session is held to its limit here, which takes this package and the engine (domain/servable/limitedSessions).
    this.App.LimitedSessions = createLimitedSessionsContract({ engineLimitedSessions: this.App.LimitedSessions })

    // Same for Servable.App.Metrics: the engine, this package and the protocols count through it without importing the
    // app; an engine without its own records into the process's OpenTelemetry meter provider, a no-op when none is set.
    if (!this.App.Metrics) {
      this.App.Metrics = MetricsContract
    }

    // Servable.App.Jobs keeps every job it registers by its id and can run one now (`runNow`), under one lock per job shared
    // with the scheduled run (servableConfig.jobs.lock, the app's). The engine's own Jobs only schedules; it is given each
    // job's handler wrapped in that lock (domain/servable/jobs, job-run door design, 2026-11-27).
    this.App.Jobs = createJobsContract({
      engineJobs: this.App.Jobs,
      lockOfJobs: () => servableConfig?.jobs?.lock,
    })

    // Additional functions this package provides on Servable.App.User on top of whatever the
    // engine's own User implementation exposes (Parse.User's logIn, logInWith, signUp, become,
    // ... - see engines/parse-server/src/register/index.js). Guarded the same way as Transaction
    // above: an engine that someday implements these itself always wins, this never overrides a
    // name that's already there.
    if (this.App.User) {
      if (!this.App.User.mintSessionTokens) {
        this.App.User.mintSessionTokens = mintSessionTokens
      }
      if (!this.App.User.refreshSessionTokens) {
        this.App.User.refreshSessionTokens = refreshSessionTokens
      }
      if (!this.App.User.checkStepUpFreshness) {
        this.App.User.checkStepUpFreshness = checkStepUpFreshness
      }
      if (!this.App.User.confirmStepUp) {
        this.App.User.confirmStepUp = confirmStepUp
      }
    }

    this.Console = console

    // Every route defined from here on runs inside a per-request scope (see lib/requestScope).
    wrapRouteDefine({ Route: this.App.Route })

    if (this.App.Route) {
      this.App.Route.Constants = {
        Methods: {
          GET: 'get',
          POST: 'post',
          PUT: 'put',
          DELETE: 'delete',
          OPTIONS: 'options',
        },
        RateLimiting: {
          Type: {
            FixedByIp: 'fixed-by-ip'
          }
        },
        Cache: {
          Type: {
            InMemory: 'memory'
          }
        }
      }
    }
    // this.AppNative = await this._engine.adaptAppNative({ servableConfig: this.servableConfig })
    this.AppNative = app
  }
}

