package dev.mote.collector.plugins

/** Direct lifecycle and module runtime for Android's built-in compiled
 * collectors, durable transport, shortcuts, and local utilities.
 * Replaces the retired APK-internal plugin host and manifest owner tags. */
class PluginOwnerSession internal constructor(
    val host: NativeAppRuntime,
    val identity: PluginInstanceIdentity,
    val capabilities: Set<String>,
) {
    internal val jobs = LinkedHashMap<String, PluginJob>()
    internal val routes = LinkedHashMap<String, PluginRouteFactory>()
    internal val services = LinkedHashMap<String, PluginServiceRegistration>()
    internal val disposers = mutableListOf<() -> Unit>()
    internal var revoked = false
    val routeState = mutableMapOf<String, String>()
    private val views = mutableMapOf<String?, PluginViewSession>()
    val view: PluginViewSession? get() = views[null]

    fun registerRoute(routeId: String, factory: PluginRouteFactory) {
        check(!revoked) { "scope is revoked" }
        require(!routes.containsKey(routeId)) { "route already registered: $routeId" }
        routes[routeId] = factory
    }

    fun registerService(service: PluginServiceRegistration) {
        check(!revoked) { "scope is revoked" }
        require(!services.containsKey(service.id)) { "service already registered: ${service.id}" }
        services[service.id] = service
    }

    fun registerJob(job: PluginJob) {
        check(!revoked) { "scope is revoked" }
        require(!jobs.containsKey(job.id)) { "job already registered: ${job.id}" }
        jobs[job.id] = job
    }

    fun defer(dispose: () -> Unit) { disposers += dispose }

    fun createView(): PluginViewSession = replaceView(null)
    fun createView(slotKey: String): PluginViewSession = replaceView(slotKey)

    private fun replaceView(slot: String?): PluginViewSession {
        check(!revoked) { "scope is revoked" }
        views[slot]?.dispose()
        return PluginViewSession(this).also { session ->
            views[slot] = session
            session.defer { views.remove(slot, session) }
        }
    }

    internal fun disposeViews() = views.values.toList().flatMap { it.dispose() }
}

data class PluginJob(val id: String, val durable: Boolean = false, val drain: (() -> Unit)? = null)

typealias PluginRouteFactory = (session: PluginViewSession, container: Any) -> PluginViewContribution
data class PluginServiceRegistration(val id: String, val capability: String)

data class PluginInstanceDescriptor(
    val identity: PluginInstanceIdentity,
    val capabilities: Set<String>,
    val requires: List<NativeRequirement> = emptyList(),
    val desired: Boolean = true,
    val compatible: Boolean = true,
)

class NativeAppRuntime(val registry: NativePluginRegistry) {
    private val scopes = LinkedHashMap<String, PluginOwnerSession>()
    private var closing = false
    private var quitResult: List<Throwable>? = null

    fun scope(instanceId: String): PluginOwnerSession? = scopes[instanceId]

    fun route(pageId: String): PluginRouteFactory? = routeOwner(pageId)?.routes?.get(pageId)
    fun routeOwner(pageId: String): PluginOwnerSession? =
        scopes.values.filter { !it.revoked && it.routes.containsKey(pageId) }.singleOrNull()

    fun route(packageId: String, routeId: String): PluginRouteFactory? =
        routeOwner(packageId, routeId)?.routes?.get(routeId)
    fun routeOwner(packageId: String, routeId: String): PluginOwnerSession? =
        scopes.values.singleOrNull { !it.revoked && it.identity.packageId == packageId && it.routes.containsKey(routeId) }

    fun createScope(descriptor: PluginInstanceDescriptor): PluginResult<PluginOwnerSession> {
        if (closing) return PluginResult.Failed("closing", "runtime is shutting down", descriptor.identity.packageId, descriptor.identity.instanceId)
        if (scopes.containsKey(descriptor.identity.instanceId))
            return PluginResult.Failed("duplicate_instance", "scope already exists", descriptor.identity.packageId, descriptor.identity.instanceId)
        if (!descriptor.desired || !descriptor.compatible)
            return PluginResult.Failed("not_admitted", "instance is not desired or compatible", descriptor.identity.packageId, descriptor.identity.instanceId)
        for (requirement in descriptor.requires) {
            if (registry.availability(requirement) != PluginAvailability.ACTIVE)
                return PluginResult.Failed("requires_build", "missing provider ${requirement.capability}@${requirement.apiVersion}", descriptor.identity.packageId, descriptor.identity.instanceId)
        }
        val scope = PluginOwnerSession(this, descriptor.identity, descriptor.capabilities)
        scopes[descriptor.identity.instanceId] = scope
        return PluginResult.Ok(scope)
    }

    fun <T> startPlugin(scope: PluginOwnerSession, factory: (PluginOwnerSession) -> T): PluginResult<T> = try {
        PluginResult.Ok(factory(scope))
    } catch (error: Throwable) {
        revokeScope(scope, keepDurable = true)
        PluginResult.Failed("startup_failed", error.message ?: "module startup failed", scope.identity.packageId, scope.identity.instanceId)
    }

    fun onViewRecreated(owner: PluginOwnerSession) = owner.createView()
    fun onViewRecreated(owner: PluginOwnerSession, slotKey: String) = owner.createView(slotKey)

    fun quit(): List<Throwable> {
        quitResult?.let { return it }
        closing = true
        for (scope in scopes.values) scope.revoked = true
        val errors = mutableListOf<Throwable>()
        val drains = scopes.values.flatMap { it.jobs.values.filter { j -> j.durable && j.drain != null }.map { j -> j.drain!! } }
        for (drain in drains) runCatching { drain() }.onFailure { errors += it }
        for (scope in scopes.values.toList()) errors += revokeScope(scope, keepDurable = false)
        scopes.clear()
        quitResult = errors
        return errors
    }

    fun stopScope(instanceId: String): List<Throwable> {
        val scope = scopes[instanceId] ?: return emptyList()
        val errors = revokeScope(scope, keepDurable = false)
        scopes.remove(instanceId)
        return errors
    }

    private fun revokeScope(scope: PluginOwnerSession, keepDurable: Boolean): List<Throwable> {
        val errors = mutableListOf<Throwable>()
        scope.revoked = true
        errors += scope.disposeViews()
        for (id in scope.jobs.keys.toList()) {
            val job = scope.jobs.getValue(id)
            if (!(keepDurable && job.durable)) scope.jobs.remove(id)
        }
        scope.routes.clear(); scope.services.clear()
        for (dispose in scope.disposers.asReversed()) runCatching { dispose() }.onFailure { errors += it }
        scope.disposers.clear()
        return errors
    }
}

/** Direct registration of Android's compiled native capability modules. */
fun NativePluginRegistry.registerBuiltinModules(buildId: String) {
    CapturePlugin.register(this, buildId)
    registerSync(buildId)
    SourceProviderPlugin.register(this, buildId)
    StorageBackupPlugin.register(this, buildId)
    SystemEntriesPlugin.register(this, buildId)
    NotesPlugin.register(this, buildId)
    NativeLibraryPlugin.register(this, buildId)
    NativeAskPlugin.register(this, buildId)
    NativeWorkDiscoveryPlugin.register(this, buildId)
    ManagedCalendarPlugin.register(this, buildId)
    registerPluginCenter(buildId)
    NativeAdministrationPlugin.register(this, buildId)
    NativeSystemToolsPlugin.register(this, buildId)
    AssistantPlugin.register(this, buildId)
}
