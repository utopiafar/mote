package dev.mote.collector

import org.junit.Assert.*
import org.junit.Test

class PageNavigationTest {
    @Test fun forwardNavigationUsesVisitedPagesAndRefreshNeverPushes() {
        val navigation = PageNavigation()
        navigation.change(Page.LIBRARY, PageChange.TAB_ROOT)
        navigation.change(Page.SETTINGS)
        navigation.change(Page.CAPTURE)
        navigation.change(Page.PRIVACY)
        navigation.change(Page.PRIVACY, PageChange.REFRESH)
        assertEquals(listOf("LIBRARY", "SETTINGS", "CAPTURE_ENGINE"), navigation.snapshot().previous)
        navigation.change(navigation.previous!!, PageChange.POP)
        assertEquals(Page.CAPTURE, navigation.current)
        navigation.change(navigation.previous!!, PageChange.POP)
        assertEquals(Page.SETTINGS, navigation.current)
        navigation.change(navigation.previous!!, PageChange.POP)
        assertEquals(Page.LIBRARY, navigation.current)
        assertFalse(navigation.canGoBack)
    }

    @Test fun settingsAndServicesReturnToTheirActualEntryNotTheLastDailyTab() {
        for (source in listOf(Page.ACTIVITY, Page.MEMORY, Page.SOURCES, Page.PRIVACY)) {
            for (destination in listOf(Page.SETTINGS, Page.SERVICES, Page.CONNECTION)) {
                val navigation = PageNavigation()
                navigation.change(source, PageChange.ENTRY)
                navigation.change(destination)
                assertEquals(source, navigation.previous)
                navigation.change(source, PageChange.POP)
                assertEquals(source, navigation.current)
                assertNull(navigation.previous)
            }
        }
    }

    @Test fun externalConfigurationEntryIsARootAndInternalChildrenStillPop() {
        for (root in listOf(Page.PRIVACY, Page.CAPTURE, Page.PROCESSING, Page.STORAGE, Page.PERMISSIONS, Page.CONNECTION)) {
            val navigation = PageNavigation()
            navigation.change(root, PageChange.ENTRY, PageEntry(root, returnToCaller = true))
            assertNull(navigation.previous)
            assertTrue(navigation.canGoBack)
            navigation.change(Page.SETTINGS)
            navigation.change(root, PageChange.POP)
            assertEquals(root, navigation.current)
            assertNull(navigation.previous)
            assertEquals(root, navigation.externalEntry)
        }
    }

    @Test fun tabSelectionResetsTheStackAndExternalContractEvenOnTheSameTab() {
        val navigation = PageNavigation()
        navigation.change(Page.SETTINGS, PageChange.ENTRY, PageEntry(Page.SETTINGS, true, true))
        navigation.change(Page.LIBRARY)
        navigation.change(Page.LIBRARY, PageChange.TAB_ROOT)
        assertNull(navigation.previous)
        assertNull(navigation.externalEntry)
        assertFalse(navigation.returnToCaller)
        assertFalse(navigation.returnToCentral)
        assertFalse(navigation.canGoBack)
    }

    @Test fun saveAndRestorePreservesTheFullStackAndBothReturnContracts() {
        val navigation = PageNavigation()
        navigation.change(Page.CAPTURE, PageChange.ENTRY, PageEntry(Page.CAPTURE, true, true))
        navigation.change(Page.PRIVACY)
        navigation.change(Page.PERMISSIONS)
        val saved = navigation.snapshot()
        assertEquals(listOf("CAPTURE_ENGINE", "PRIVACY"), saved.previous)
        assertEquals("CAPTURE_ENGINE", saved.externalEntry)
        val restored = PageNavigation().apply { restore(saved) }
        assertEquals(saved, restored.snapshot())
        restored.change(restored.previous!!, PageChange.POP)
        restored.change(restored.previous!!, PageChange.POP)
        assertEquals(Page.CAPTURE, restored.current)
        assertNull(restored.previous)
        assertTrue(restored.returnToCentral)
    }

    @Test fun newEntryReplacesHistoryAndDoesNotInheritThePreviousContract() {
        val navigation = PageNavigation()
        navigation.change(Page.CONNECTION, PageChange.ENTRY, PageEntry(Page.CONNECTION, false, true))
        navigation.change(Page.SETTINGS)
        navigation.change(Page.STORAGE, PageChange.ENTRY, PageEntry(Page.STORAGE, true))
        assertNull(navigation.previous)
        assertEquals(Page.STORAGE, navigation.externalEntry)
        assertFalse(navigation.returnToCentral)
        navigation.change(Page.ASK, PageChange.ENTRY, PageEntry(Page.ASK))
        assertFalse(navigation.canGoBack)
        assertFalse(navigation.returnToCaller)
    }

    @Test fun oldAndUnknownPageStringsRestoreSafelyWithoutInventingParents() {
        assertEquals(Page.PRIVACY, Page.requested("CAPTURE"))
        assertEquals(Page.PRIVACY, Page.requested("CAPTURE_SCOPE"))
        assertEquals(Page.PRIVACY, Page.requested("OBSERVATIONS"))
        assertEquals(Page.CAPTURE, Page.requested("CAPTURE_ENGINE"))
        assertEquals(Page.ASK, Page.requested("MANAGE"))
        assertEquals(Page.ASK, Page.requested("OVERVIEW"))
        assertNull(Page.requested("REMOVED_PAGE"))
        val navigation = PageNavigation()
        navigation.restore(PageNavigation.Snapshot("PERMISSIONS", listOf("REMOVED_PAGE", "CAPTURE"), "CAPTURE", true, false))
        assertEquals(Page.PRIVACY, navigation.previous)
        assertEquals(Page.PRIVACY, navigation.externalEntry)
        navigation.restore(PageNavigation.Snapshot("REMOVED_PAGE", listOf("SETTINGS"), "STORAGE", true, true))
        assertEquals(Page.ASK, navigation.current)
        assertFalse(navigation.canGoBack)
    }
}
