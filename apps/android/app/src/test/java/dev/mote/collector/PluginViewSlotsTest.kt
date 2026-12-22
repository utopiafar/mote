package dev.mote.collector

import dev.mote.collector.plugins.*
import org.junit.Assert.*
import org.junit.Test

class PluginViewSlotsTest {
    @Test fun recreatingOneSlotLeavesSiblingsAndDefaultAliveUntilStopOrQuit() {
        for (quit in listOf(false, true)) {
            val host = NativeAppRuntime(NativePluginRegistry())
            val owner = (host.createScope(PluginInstanceDescriptor(
                PluginInstanceIdentity("assistant", "test", "one"), emptySet(),
            )) as PluginResult.Ok).value
            val default = owner.createView()
            val feed = host.onViewRecreated(owner, "feed")
            val ideas = owner.createView("ideas")
            val goals = owner.createView("goals")
            assertSame(default, owner.view)
            val next = host.onViewRecreated(owner, "feed")
            assertTrue(feed.disposed)
            assertFalse(default.disposed || ideas.disposed || goals.disposed)
            val replacement = host.onViewRecreated(owner)
            assertTrue(default.disposed)
            assertSame(replacement, owner.view)
            var disposals = 0
            val active = listOf(next, ideas, goals, replacement)
            active.forEach { assertFalse(it.disposed); it.defer { disposals++ } }
            if (quit) host.quit() else host.stopScope("one")
            assertEquals(4, disposals)
            assertTrue(active.all { it.disposed })
            assertNull(owner.view)
            assertThrows(IllegalStateException::class.java) { owner.createView("late") }
        }
    }

    @Test fun lifecycleAndRefreshWaitForEachContributionAndIgnoreDuplicates() {
        val host = NativeAppRuntime(NativePluginRegistry())
        val session = (host.createScope(PluginInstanceDescriptor(
            PluginInstanceIdentity("assistant", "test", "one"), emptySet(),
        )) as PluginResult.Ok).value.createView("test")
        val callbacks = mutableListOf<() -> Unit>()
        var completed = 0
        var paused = 0
        repeat(2) {
            session.registerView(object : PluginViewContribution {
                override val routeId = "test"
                override fun onPause() { paused++ }
                override fun onResume() { paused-- }
                override fun onRefresh(onDone: () -> Unit) { callbacks += onDone }
                override fun dispose() {}
            })
        }
        session.pause()
        assertEquals(2, paused)
        session.resume()
        assertEquals(0, paused)
        session.refresh { completed++ }
        callbacks.first()()
        callbacks.first()()
        assertEquals(0, completed)
        callbacks.last()()
        assertEquals(1, completed)
        session.dispose()
        session.refresh { completed++ }
        assertEquals(2, completed)
    }
}
