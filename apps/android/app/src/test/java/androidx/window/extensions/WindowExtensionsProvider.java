package androidx.window.extensions;

/**
 * Test-only stub matching the OEM androidx.window.extensions bootclasspath API so unit tests
 * exercise AdaptiveWindowMetrics.observeFoldingFeatures end-to-end without shipping any
 * compile/runtime dependency or production test hooks.
 */
public final class WindowExtensionsProvider {
    public static volatile Object testExtensions = null;

    private WindowExtensionsProvider() {}

    public static Object getWindowExtensions() {
        return testExtensions;
    }
}
