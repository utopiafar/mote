package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo

class RawUiTreeTest {
    private val app = "com.example.fixture"
    private fun node(text: String = "", children: List<AxNode> = emptyList()) = AxNode(app, "android.widget.TextView", text = text,
        bounds = AxBounds(10, 20, 110, 220), children = children)
    private fun count(tree: JSONObject): Int {
        val children = tree.getJSONArray("children")
        return 1 + (0 until children.length()).sumOf { count(children.getJSONObject(it)) }
    }
    @Test fun serializesExactRawNodeFieldsAndPixelBounds() {
        val tree = RawUiTree.serialize(node("hello").copy(resourceId = "$app:id/title", contentDescription = "description", clickable = true, scrollable = true), app)!!
        assertEquals(setOf("className", "viewId", "text", "contentDesc", "bounds", "clickable", "scrollable", "children"), tree.keys().asSequence().toSet())
        assertEquals("hello", tree.getString("text"))
        assertEquals("description", tree.getString("contentDesc"))
        assertTrue(tree.getBoolean("clickable")); assertTrue(tree.getBoolean("scrollable"))
        assertEquals(10, tree.getJSONObject("bounds").getInt("x"))
        assertEquals(20, tree.getJSONObject("bounds").getInt("y"))
        assertEquals(100, tree.getJSONObject("bounds").getInt("w"))
        assertEquals(200, tree.getJSONObject("bounds").getInt("h"))
    }
    @Test fun clipsOffscreenAndInvertedBoundsBeforeCalculatingDimensions() {
        val cases = listOf(
            AxBounds(-50, -20, 80, 95) to listOf(0, 0, 80, 95),
            AxBounds(-20, 10, -5, 15) to listOf(0, 10, 0, 5),
            AxBounds(15, 20, -10, -30) to listOf(15, 20, 0, 0),
            AxBounds(Int.MIN_VALUE, -8, Int.MAX_VALUE, -1) to listOf(0, 0, Int.MAX_VALUE, 0)
        )
        val tree = RawUiTree.serialize(node(children = cases.map { node().copy(bounds = it.first) }), app)!!
        cases.forEachIndexed { index, (_, expected) ->
            val bounds = tree.getJSONArray("children").getJSONObject(index).getJSONObject("bounds")
            assertEquals(expected, listOf("x", "y", "w", "h").map(bounds::getInt))
        }
    }
    @Test fun hardPrunesPasswordsSensitiveControlsAndTheirMirroringAncestors() {
        val secret = node("secret-value")
        for (private in listOf(secret.copy(password = true), secret.copy(editable = true), secret.copy(accessibilityDataSensitive = true),
            secret.copy(resourceId = "$app:id/payment_password"), secret.copy(packageName = "com.icbc"))) {
            val tree = RawUiTree.serialize(node("secret-value", listOf(private, node("safe"))), app)!!
            assertFalse(tree.toString().contains("secret-value"))
            assertEquals("", tree.getString("text"))
            assertEquals(1, tree.getJSONArray("children").length())
            assertEquals("safe", tree.getJSONArray("children").getJSONObject(0).getString("text"))
        }
        assertNull(RawUiTree.serialize(secret.copy(password = true), app))
        assertNull(RawUiTree.serialize(secret, app, setOf(app)))
    }
    @Test fun boundsNodesDepthAndUtf8BytesIncludingEscapingAndMultibyteText() {
        val wide = RawUiTree.serialize(node(children = List(2000) { node() }), app)!!
        assertTrue(count(wide) in 2..256)
        assertTrue(wide.toString().toByteArray(Charsets.UTF_8).size <= RawUiTree.MAX_BYTES)
        for (text in listOf("界面😀".repeat(1000), "\"\n\\".repeat(1000))) {
            val bounded = RawUiTree.serialize(node(children = List(500) { node(text) }), app)!!
            assertTrue(count(bounded) <= 256)
            assertTrue(bounded.toString().toByteArray(Charsets.UTF_8).size <= 32 * 1024)
            assertEquals(bounded.toString(), JSONObject(bounded.toString()).toString())
        }
        var deep = node("leaf")
        repeat(100) { deep = node(children = listOf(deep)) }
        assertTrue(count(RawUiTree.serialize(deep, app)!!) <= 33)
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class UiPageReaderPrivacyTest {
    @Test fun passwordInputIsPrunedBeforeReadingTextAndMarkedForCalibrationBlock() {
        val node = AccessibilityNodeInfo.obtain().apply {
            packageName = "com.example.fixture"; className = "android.widget.EditText"
            isVisibleToUser = true; isPassword = true; text = "never-upload"
            setBoundsInScreen(Rect(0, 0, 100, 100))
        }
        val result = UiPageReader.readTree(node, "com.example.fixture", "1", "Activity", Rect(0, 0, 100, 100), emptyList(), emptyList())
        assertTrue(result.hasPassword)
        assertNull(result.root)
        assertEquals(0, result.snapshot.getJSONArray("nodes").length())
        assertFalse(result.snapshot.toString().contains("never-upload"))
    }
    @Test fun partialMaskDoesNotHidePasswordDescendantsFromInspection() {
        val root = AccessibilityNodeInfo.obtain().apply {
            packageName = "com.example.fixture"; className = "android.widget.FrameLayout"; isVisibleToUser = true
            setBoundsInScreen(Rect(0, 0, 100, 100))
        }
        val password = AccessibilityNodeInfo.obtain().apply {
            packageName = "com.example.fixture"; className = "android.widget.EditText"; isVisibleToUser = true
            isPassword = true; text = "outside-mask-secret"; setBoundsInScreen(Rect(50, 50, 90, 90))
        }
        org.robolectric.Shadows.shadowOf(root).addChild(password)
        val result = UiPageReader.readTree(root, "com.example.fixture", "1", "Activity", Rect(0, 0, 100, 100), listOf(Rect(0, 0, 10, 10)), emptyList())
        assertTrue(result.hasPassword)
        assertEquals(1, result.snapshot.getJSONArray("ocrMasks").length())
        assertFalse(result.snapshot.toString().contains("outside-mask-secret"))
    }
    @Test fun numericPasswordInputTypeAndSensitiveViewIdsCannotBypassPasswordFlag() {
        for ((id, input) in listOf("fixture:id/plain" to 0x12, "fixture:id/pay_pin" to 0)) {
            val node = AccessibilityNodeInfo.obtain().apply {
                packageName = "com.example.fixture"; className = "android.view.View"
                isVisibleToUser = true; text = "123456"; inputType = input; viewIdResourceName = id
                setBoundsInScreen(Rect(0, 0, 100, 100))
            }
            val result = UiPageReader.readTree(node, "com.example.fixture", "1", "Activity", Rect(0, 0, 100, 100), emptyList(), emptyList())
            assertTrue(result.hasPassword); assertNull(result.root)
            assertFalse(result.snapshot.toString().contains("123456"))
        }
    }
}
