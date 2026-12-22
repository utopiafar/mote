package dev.mote.collector

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.Executors

class SyncBlobStoreTest {
    @get:Rule val temp = TemporaryFolder()
    private val store get() = SyncBlobStore(temp.root)
    private val abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

    @Test fun streamsToHashBucketAndSkipsExistingOriginal() {
        val bytes = "abc".toByteArray()
        val meta = store.put(bytes)
        assertEquals(BlobMeta(abc, 3), meta)
        val file = store.fileFor(abc)
        assertEquals(temp.root.resolve("ba/$abc"), file)
        assertArrayEquals(bytes, file.readBytes())
        assertTrue(file.setLastModified(123000))
        assertEquals(meta, store.put(bytes.inputStream()))
        assertEquals(123000L, file.lastModified())
        assertTrue(store.exists(abc))
        assertTrue(store.delete(abc))
        assertFalse(store.exists(abc))
        assertThrows(IllegalArgumentException::class.java) { store.delete("../$abc") }
        assertThrows(IllegalArgumentException::class.java) { store.fileFor(abc.uppercase()) }
    }

    @Test fun failedStreamNeverPublishesPartialDataOrLeavesTempFile() {
        val broken = object : InputStream() {
            var offset = 0
            override fun read(): Int {
                if (offset == 3) throw IOException("generated stream failure")
                return "abc"[offset++].code
            }
        }
        assertThrows(IOException::class.java) { store.put(broken) }
        assertTrue(temp.root.listFiles()!!.isEmpty())
    }

    @Test fun concurrentIdenticalWritersAndExplicitSweepKeepOnlyReferencedObjects() {
        val bytes = ByteArray(200_000) { it.toByte() }
        val pool = Executors.newFixedThreadPool(4)
        try {
            val writes = List(8) { pool.submit<BlobMeta> { store.put(bytes.inputStream()) } }
            val hash = writes.map { it.get().sha256 }.distinct().single()
            assertArrayEquals(bytes, store.fileFor(hash).readBytes())
            store.put("abc".toByteArray())
            assertEquals(1, store.sweepUnreferenced(setOf(hash)))
            assertEquals(listOf(store.fileFor(hash)), temp.root.walk().filter { it.isFile }.toList())
            assertEquals(0, store.sweepUnreferenced(setOf(hash)))
        } finally { pool.shutdownNow() }
    }
}
