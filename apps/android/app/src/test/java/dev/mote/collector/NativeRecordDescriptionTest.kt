package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class NativeRecordDescriptionTest {
    private val id="0614f9ca-c290-40ba-9f40-ab5313d021a8"
    private fun entry(text:String="Original separate description",revision:Any=1,fingerprint:String="a".repeat(64))=
        JSONObject().put("targetId",id).put("revision",revision).put("fingerprint",fingerprint).put("note",text)
    private fun record(annotations:JSONArray=JSONArray().put(entry()))=
        JSONObject().put("id",id).put("ocrText","Literal original body").put("metadata",JSONObject().put("ownerDescription","Local independent draft")).put("attributionContext",JSONObject().put("itemAnnotations",annotations))
    @Test fun localMetadataAndCentralAnnotationRemainSeparateWithoutChangingTheBody(){
        val row=record();assertEquals(listOf("Local independent draft"),NativeRecordDescription.read(row,false));assertEquals(listOf("Original separate description"),NativeRecordDescription.read(row,true));assertEquals("Literal original body",row.getString("ocrText"))
        row.remove("attributionContext");assertTrue("A remote reader must not fall back to local-input metadata",NativeRecordDescription.read(row,true).isEmpty())
    }
    @Test fun sourceDescriptionsNeverBecomeRecordDescriptionsAndMissingAnnotationsAreHidden(){
        val row=record(JSONArray());row.getJSONObject("attributionContext").put("sourceContexts",JSONArray().put(JSONObject().put("sourceId","source").put("version",1).put("fingerprint","b".repeat(64)).put("description","Source scope only")));assertTrue(NativeRecordDescription.read(row,true).isEmpty())
    }
    @Test fun exactParentContextCanBeReadAndMalformedPinsAreRejected(){
        val row=record().put("id","7972977a-4e68-4b99-9574-e5aee1fbe173");assertEquals(listOf("Original separate description"),NativeRecordDescription.read(row,true))
        assertTrue(NativeRecordDescription.read(record(JSONArray().put(entry(revision=0))),true).isEmpty())
        assertTrue(NativeRecordDescription.read(record(JSONArray().put(entry(fingerprint="bad"))),true).isEmpty())
        assertEquals(listOf("Updated"),NativeRecordDescription.read(record(JSONArray().put(entry(text="Updated",revision=2))),true))
    }
    @Test fun conflictingSamePinEntriesAreNeverChosenArbitrarily(){
        assertTrue(NativeRecordDescription.read(record(JSONArray().put(entry("one")).put(entry("two"))),true).isEmpty());assertEquals(listOf("Original separate description"),NativeRecordDescription.read(record(JSONArray().put(entry()).put(entry())),true))
    }
}
