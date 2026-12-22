package dev.mote.collector

import android.app.UiAutomation
import android.content.ComponentName
import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.WorkManager
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit

/** Real AccessibilityService and screenshot API, restricted to this test APK's generated pages. */
@RunWith(AndroidJUnit4::class)
class UiPageServiceInstrumentedTest {
    @Test fun generatedIndependentChannelsUseTheActualCollectionLifecycle() {
        val instrumentation=InstrumentationRegistry.getInstrumentation()
        val context=instrumentation.targetContext
        val automation=instrumentation.getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        automation.serviceInfo=automation.serviceInfo.apply { flags=flags or android.accessibilityservice.AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or android.accessibilityservice.AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS }
        fun shell(command: String)=automation.executeShellCommand(command).use { android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { reader -> reader.readText().trim() } }
        require(context.packageName=="dev.mote.collector.dev" && shell("getprop ro.boot.qemu.avd_name") in setOf("mote_fixture_api35","mote_fixture_api37"))
        val settings=Settings(context)
        require(!settings.enabled && context.queue().depth()==0 && !CaptureAccessibilityService.connected && !ProjectionService.running)
        val prefs=context.getSharedPreferences("mote",0);val original=prefs.all.toMap()
        val previousServices=shell("settings get secure enabled_accessibility_services")
        val previousEnabled=shell("settings get secure accessibility_enabled")
        val fixture=context.packageName+".test"
        val version=context.packageManager.getPackageInfo(fixture,0).versionName.orEmpty()
        require(version.isNotBlank()) { "Generated test APK must declare its exact version" }
        require(context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)==android.content.pm.PackageManager.PERMISSION_GRANTED) { "The generated-only host runner must grant and restore notification permission outside Instrumentation" }
        fun waitFor(label: String, check: () -> Boolean) {
            val deadline=android.os.SystemClock.elapsedRealtime()+30000
            while(!check()) { if(android.os.SystemClock.elapsedRealtime()>=deadline) {
                val service=CaptureAccessibilityService.instance
                val identity=service?.let { target -> listOf("pagePackage","pageActivity","activityClasses").joinToString { key -> val field=target.javaClass.getDeclaredField(key);field.isAccessible=true;"$key=${field.get(target)}" } }
                val root=service?.rootInActiveWindow
                val structure=try { if(root?.packageName?.toString()==context.packageName+".test") {
                    val bounds=android.graphics.Rect();root.getBoundsInScreen(bounds)
                    val all=service.windows
                    val target=all.firstOrNull { it.id==root.windowId }
                    val occlusions=all.filter { target!=null && it.layer>target.layer }.map { android.graphics.Rect().also(it::getBoundsInScreen) }
                    val sample=UiPageReader.read(root,root.packageName.toString(),"generated","generated",bounds,emptyList(),occlusions)
                    val nodes=sample.getJSONArray("nodes")
                    "occlusions=$occlusions; truncated=${sample.getBoolean("truncated")}; nodes="+(0 until nodes.length()).joinToString { index -> val node=nodes.getJSONObject(index);"${node.optString("resourceId")}:${node.optString("text").length}:${node.optJSONObject("bounds")}" }
                } else "generated root unavailable" } finally { @Suppress("DEPRECATION") root?.recycle() }
                fail(label+": "+settings.message()+"; "+identity+"; "+structure+"; fixtureVersion="+context.packageManager.getPackageInfo(context.packageName+".test",0).versionName)
            };Thread.sleep(100) }
        }
        fun stop() {
            settings.enabled=false;instrumentation.runOnMainSync { CaptureAccessibilityService.instance?.stopCapture() }
            waitFor("capture drained"){ConnectionGuard.processing.get()==0}
        }
        // A transport batch intentionally separates metadata windows from image records.
        fun rows(): List<JSONObject> = context.queue().syncIds(limit=100).mapNotNull {context.queue().capture(it)}
        fun clear() { context.queue().dedupeIds().forEach { context.queue().removeGeneratedRecord(it) } }
        fun values(objectValue:JSONObject,name:String):List<String> {
            val fields=objectValue.getJSONArray("fields")
            val field=(0 until fields.length()).map(fields::getJSONObject).singleOrNull {it.getString("name")==name}?:return emptyList()
            val values=field.getJSONArray("values");return (0 until values.length()).map {values.getJSONObject(it).getString("text")}
        }
        fun field(name: String, required: Boolean = false, cardinality: String = "one")=JSONObject().put("select",JSONObject().put("resourceId","$fixture:id/mote_fixture_$name")).put("required",required).put("cardinality",cardinality)
        val article=JSONObject().put("formatVersion",3).put("id","generated.article").put("version","1").put("platform","android").put("appId",fixture).put("appVersion",version)
            .put("activity",ExternalFixtureActivity::class.java.name).put("kind","article").put("region",JSONObject().put("resourceId","$fixture:id/mote_fixture_article"))
            .put("fields",JSONObject().put("title",field("title",true)).put("author",field("author")).put("url",field("url")).put("body",field("body",true,"many")))
        val product=JSONObject().put("formatVersion",3).put("id","generated.product").put("version","1").put("platform","android").put("appId",fixture).put("appVersion",version)
            .put("activity",ExternalFixtureActivity::class.java.name).put("kind","product").put("region",JSONObject().put("resourceId","$fixture:id/mote_fixture_products"))
            .put("repeat",JSONObject().put("resourceId","$fixture:id/mote_fixture_card")).put("repeatParent",JSONObject().put("resourceId","$fixture:id/mote_fixture_products"))
            .put("fields",JSONObject().put("title",field("product_title",true)).put("url",field("product_url")).put("item_id",field("product_id")))
        val base=settings.read().copy(server="",token="",syncMode="manual",mode="accessibility",intervalSeconds=5,screenCollectionEnabled=true,mediaCollectionEnabled=false,notificationCollectionEnabled=false,deviceEventCollectionEnabled=false,
            excludedPackages="",masks="",localContentOcr=false,appCollectionRules=AppCollectionRules.fromLines(AppCollectionMode.OFF,"$fixture=duration_structured").json(),chargingOnly=false,batteryPauseBelowPct=0,uiPageMode="ui_preferred",imageDedupeMode="off",uploadGate=UploadGateConfig(false))
        fun renderedScene(scene: String): Boolean {
            automation.clearCache()
            val root=automation.rootInActiveWindow ?: return false
            try {
                if(root.packageName?.toString()!=fixture)return false
                val viewport=android.graphics.Rect();root.getBoundsInScreen(viewport)
                val all=automation.windows
                val target=all.firstOrNull { it.id==root.windowId } ?: return false
                val occlusions=all.filter { it.layer>target.layer }.map { android.graphics.Rect().also(it::getBoundsInScreen) }
                val fields=linkedMapOf<String,MutableList<String>>()
                val visibleText=mutableListOf<String>();var count=0
                var imageVisible = false
                fun visit(node: android.view.accessibility.AccessibilityNodeInfo, depth: Int) {
                    if(depth>40 || count++>=128 || !node.isVisibleToUser)return
                    if (node.className?.toString() == "android.widget.ImageView") imageVisible = true
                    val text=node.text?.toString().orEmpty()
                    val bounds=android.graphics.Rect();node.getBoundsInScreen(bounds)
                    if(!bounds.isEmpty && viewport.contains(bounds) && occlusions.none { android.graphics.Rect.intersects(it,bounds) }) {
                        visibleText.add(text);fields.getOrPut(node.viewIdResourceName.orEmpty()){mutableListOf()}.add(text)
                    }
                    for(index in 0 until node.childCount) {
                        val child=node.getChild(index)?:continue
                        try { visit(child,depth+1) } finally { @Suppress("DEPRECATION") child.recycle() }
                    }
                }
                visit(root,0)
                fun has(name: String, text: String)=fields["$fixture:id/mote_fixture_$name"]?.contains(text)==true
                val title=has("title","Generated article title")
                return when(scene) {
                    "article" -> title && has("body","Generated original paragraph one.\nGenerated original paragraph two.")
                    "private" -> title && has("body","GENERATED_BLOCKED_LITERAL")
                    "missingBody" -> title && has("url","https://example.invalid/articles/generated") && !fields.containsKey("$fixture:id/mote_fixture_body")
                    "product" -> (0..1).all { index -> has("product_title","Generated product $index") && has("product_id","generated-item-$index") && has("product_url","https://example.invalid/items/$index") }
                    "canvas" -> imageVisible && visibleText.all { it.isBlank() }
                    "empty" -> visibleText.contains("Generated page without structured article or product fields")
                    else -> false
                }
            } finally { @Suppress("DEPRECATION") root.recycle() }
        }
        fun show(scene: String, image: Boolean = false) {
            instrumentation.runOnMainSync { context.startActivity(Intent().setComponent(ComponentName(fixture,ExternalFixtureActivity::class.java.name)).putExtra("pageScene",scene).putExtra("pageImage",image).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)) }
            waitFor("generated fixture foreground and actual Activity event"){
                val service=CaptureAccessibilityService.instance
                val activity=service?.let { target -> val field=target.javaClass.getDeclaredField("pageActivity");field.isAccessible=true;field.get(target) }
                service?.windowSnapshot()?.foreground==fixture && MoteApplication.visibleActivities==0 && activity==ExternalFixtureActivity::class.java.name && renderedScene(scene)
            }
        }
        fun begin(scene: String, config: CollectorConfig = base.copy(uiPageRules=JSONArray().put(article).put(product).toString()), image: Boolean = false) {
            stop();clear();settings.save(config)
            show(scene, image)
            settings.screenStatus(MoteI18n.text("锁屏或熄屏，暂停采集"))
            settings.enabled=true
        }
        // Allow two scheduled observations before testing the stop/switch drain.
        fun observeInterval() = Thread.sleep(base.intervalSeconds * 2_000L + 1_000L)
        var testFailure: Throwable? = null
        try {
            WorkManager.getInstance(context).cancelAllWork().result.get(20,TimeUnit.SECONDS)
            shell("settings put secure enabled_accessibility_services ${context.packageName}/dev.mote.collector.CaptureAccessibilityService")
            shell("settings put secure accessibility_enabled 1")
            shell("input keyevent KEYCODE_WAKEUP");shell("wm dismiss-keyguard")
            waitFor("real accessibility service connected"){CaptureAccessibilityService.connected}
            begin("article")
            waitFor("article field record"){rows().any { it.optString("source")=="ui_page" }}
            observeInterval()
            stop()
            assertEquals(1, rows().count { it.optString("source") == "ui_page" })
            assertTrue(rows().any { it.optString("source") == "activity" && it.getLong("durationMs") > 0 })
            val articleRows=rows();assertTrue(articleRows.all { it.getString("source") in setOf("ui_page","activity") });assertEquals(0,context.queue().inventory().images)
            val observed=articleRows.first { it.getString("source")=="ui_page" }.getJSONObject("metadata").getJSONObject("uiPage")
            assertFalse(observed.has("nodes"));assertEquals("Generated article title",values(observed.getJSONArray("objects").getJSONObject(0),"title").single())
            assertTrue(UiPageRules.text(observed).contains("Generated original paragraph two."))
            val args=InstrumentationRegistry.getArguments()
            val fixtureCentralUrl=args.getString("fixtureCentralUrl")
            val fixtureCentralToken=args.getString("fixtureCentralToken")
            require(fixtureCentralUrl.isNullOrBlank()==fixtureCentralToken.isNullOrBlank()) {"Fixture central URL and token must be provided together"}
            if(!fixtureCentralUrl.isNullOrBlank()) {
                require(Regex("http://10\\.0\\.2\\.2:[0-9]+").matches(fixtureCentralUrl)&&java.net.URI(fixtureCentralUrl).port in 1..65535)
                require(fixtureCentralToken!!.length>=32)
                val id=articleRows.first {it.getString("source")=="ui_page"}.getString("id")
                // Use the actual outbox wire payload; capture() above is a display projection.
                val wire=context.queue().queue.peekBatch(true,true,100).single { it.id==id }
                val ack=SyncBatchClient().postBatch(fixtureCentralUrl,fixtureCentralToken,listOf(wire))
                assertEquals(id,(ack.acked+ack.duplicates).single().id)
            }
            begin("product")
            waitFor("two independent product field records"){rows().count { it.optString("source")=="ui_page" }>=2}
            stop()
            val products=rows().filter { it.getString("source")=="ui_page" }.map { it.getJSONObject("metadata").getJSONObject("uiPage").getJSONArray("objects").getJSONObject(0) }
            assertEquals(setOf("generated-item-0","generated-item-1"),products.flatMap { values(it,"item_id") }.toSet());assertEquals(0,context.queue().inventory().images)
            val both=base.copy(appCollectionRules=AppCollectionRules.fromLines(AppCollectionMode.OFF,"$fixture=content").json(),uiPageRules=JSONArray().put(article).put(product).toString())
            begin("article",both)
            waitFor("readable article"){rows().any { it.optString("source") == "ui_page" }}
            observeInterval()
            assertEquals(0, context.queue().inventory().images)
            show("canvas")
            waitFor("selected screenshot and structured fields both persist"){rows().any {it.optString("source")=="ui_page"}&&context.queue().inventory().images>0};stop()
            assertTrue(rows().any {it.optString("source")=="screen"})
            for(scene in listOf("missingBody","empty")) {
                begin(scene,both,image=true);waitFor("selected screenshot survives missing fields"){context.queue().inventory().images>0};stop()
                assertTrue(rows().any { it.getString("source")=="screen" });assertFalse(rows().any { it.getString("source")=="ui_page" })
                begin(scene)
                waitFor("visible text survives via semantic fallback") { rows().any {
                    it.optString("source") == "ui_page" && it.getJSONObject("metadata").getJSONObject("uiPage").getString("adapterId") == SemanticTreeBuilder.ADAPTER_ID
                } }
                stop()
                assertEquals(0,context.queue().inventory().images)
            }
            begin("canvas")
            observeInterval()
            stop()
            assertEquals(0,context.queue().inventory().images)
            assertTrue(rows().isNotEmpty())
            assertTrue(rows().all { it.getString("source") == "activity" && it.getLong("durationMs") > 0 })
            val wrong=JSONObject(article.toString()).put("appVersion",version+"-wrong")
            begin("article",both.copy(uiPageRules=JSONArray().put(wrong).toString()),image=true)
            waitFor("wrong version keeps independently selected screenshot"){context.queue().inventory().images>0};stop();assertFalse(rows().any { it.getString("source")=="ui_page" })
            for(choice in AppCollectionMode.entries) {
                val selected=base.copy(appCollectionRules=AppCollectionRules.fromLines(AppCollectionMode.OFF,"$fixture=${choice.wire}").json(),uiPageRules=JSONArray().put(article).toString())
                // Exercise independent channels across a blind and a readable window. The last
                // observation before the stop drain is the newly committed article.
                if (choice.structured && (choice.duration || choice.screenshots)) {
                    begin("canvas", selected)
                    if (choice.screenshots) waitFor("canvas fallback") { context.queue().inventory().images > 0 }
                    if (choice.duration) observeInterval()
                    show("article")
                } else begin("article", selected)
                if (choice.structured) waitFor("article ${choice.wire}") { rows().any { it.optString("source") == "ui_page" } }
                else {
                    if (choice.screenshots) waitFor("explicit screenshot") { context.queue().inventory().images > 0 }
                    if (choice.duration || choice == AppCollectionMode.OFF) observeInterval()
                }
                stop()
                val records=rows()
                assertEquals(choice.wire,choice.duration,records.any {it.optString("source")=="activity"})
                assertTrue(records.filter { it.optString("source") == "activity" }.all { it.getLong("durationMs") > 0L })
                assertEquals(choice.wire,choice.screenshots,context.queue().inventory().images>0)
                assertEquals(choice.wire,choice.structured,records.any {it.optString("source")=="ui_page"})
                if(choice==AppCollectionMode.STRUCTURED)assertEquals("Structured-only success clears a previous screen pause",MoteI18n.text("页面内容已保存"),settings.screenStatus())
                assertTrue(records.filter {it.optString("source")!="activity"}.all {it.getLong("durationMs")==0L})
                val groups=records.groupBy {it.getJSONObject("metadata").getJSONObject("captureObservation").getString("id")}
                if(choice.duration&&choice.structured)assertTrue(groups.values.any {group->group.any {it.optString("source")=="activity"}&&group.any {it.optString("source")=="ui_page"}})
                for(record in records) {
                    val policy=record.getJSONObject("metadata").getJSONObject("captureObservation").getJSONObject("selected")
                    assertEquals(choice.duration,policy.getBoolean("duration"));assertEquals(choice.screenshots,policy.getBoolean("screenshots"));assertEquals(choice.structured,policy.getBoolean("structured"))
                }
            }
            val privateConfig=base.copy(uiPageRules=JSONArray().put(article).toString(),uploadGate=UploadGateConfig(true,"GENERATED_BLOCKED_LITERAL","drop"))
            val beforeRequests=Operations.ledger(context).read().getJSONObject("counts").getLong("CAPTURE_REQUESTED")
            begin("canvas",privateConfig)
            observeInterval()
            show("private")
            waitFor("structured privacy gate rejection"){settings.message().contains(MoteI18n.text("页面隐私审查未通过，已跳过"))}
            Thread.sleep(5500);stop()
            assertTrue(rows().isNotEmpty());assertTrue(rows().all {it.getString("source")=="activity"});assertEquals(0,context.queue().inventory().images);assertEquals(beforeRequests,Operations.ledger(context).read().getJSONObject("counts").getLong("CAPTURE_REQUESTED"))
        } catch(error: Throwable) { testFailure=error;throw error }
        finally {
            var cleanupFailure: Throwable? = null
            fun cleanup(action: () -> Unit) { try { action() } catch(error: Throwable) { if(cleanupFailure==null)cleanupFailure=error else cleanupFailure!!.addSuppressed(error) } }
            cleanup { stop() };cleanup { clear() }
            cleanup { WorkManager.getInstance(context).cancelAllWork().result.get(20,TimeUnit.SECONDS) }
            cleanup { instrumentation.runOnMainSync { context.startActivity(Intent().setComponent(ComponentName(fixture,ExternalFixtureActivity::class.java.name)).putExtra("finishPageFixture",true).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)) } }
            cleanup { if(previousServices=="null")shell("settings delete secure enabled_accessibility_services") else shell("settings put secure enabled_accessibility_services $previousServices") }
            cleanup { if(previousEnabled=="null")shell("settings delete secure accessibility_enabled") else shell("settings put secure accessibility_enabled $previousEnabled") }
            cleanup { waitFor("fixture accessibility service detached"){!CaptureAccessibilityService.connected} }
            cleanup { val editor=prefs.edit().clear();original.forEach { (key,value) -> when(value) { is String->editor.putString(key,value);is Boolean->editor.putBoolean(key,value);is Int->editor.putInt(key,value);is Long->editor.putLong(key,value);is Float->editor.putFloat(key,value) } };check(editor.commit()) }
            cleanupFailure?.let { if(testFailure!=null)testFailure!!.addSuppressed(it) else throw it }
        }
    }
}
