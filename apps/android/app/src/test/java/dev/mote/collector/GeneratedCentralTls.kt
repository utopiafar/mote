package dev.mote.collector

import okhttp3.OkHttpClient
import java.io.File
import java.net.InetAddress
import java.nio.file.Files
import java.security.KeyStore
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.net.ssl.X509TrustManager
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory

/** Real loopback TLS for host tests that also run against the release APK profile. */
internal class GeneratedCentralTls(backlog: Int) : AutoCloseable {
    private val previousClient = SyncHttpClient.client
    val server = contexts.first.serverSocketFactory.createServerSocket(0, backlog, InetAddress.getByName(host))
    val origin = "https://$host:${server.localPort}"

    init {
        SyncHttpClient.client = trustingLoopback(previousClient)
    }

    override fun close() {
        try {
            server.close()
        } finally {
            SyncHttpClient.client = previousClient
        }
    }

    companion object {
        private const val host = "127.0.0.1"
        val serverTls get() = contexts.first.socketFactory
        fun trustingLoopback(base: OkHttpClient) = base.newBuilder()
            .sslSocketFactory(contexts.second.socketFactory, contexts.third)
            .build()

        private val contexts by lazy {
            val directory = Files.createTempDirectory("mote-generated-tls-").toFile()
            try {
                val file = directory.resolve("server.p12")
                val log = directory.resolve("keytool.log")
                val password = UUID.randomUUID().toString()
                val process = ProcessBuilder(
                    File(System.getProperty("java.home"), "bin/keytool").absolutePath,
                    "-genkeypair", "-alias", "fixture", "-dname", "CN=$host", "-ext", "SAN=ip:$host",
                    "-keyalg", "RSA", "-keysize", "2048", "-validity", "1", "-storetype", "PKCS12",
                    "-keystore", file.absolutePath, "-storepass", password, "-noprompt",
                ).redirectErrorStream(true).redirectOutput(log).start()
                if (!process.waitFor(10, TimeUnit.SECONDS)) {
                    process.destroyForcibly()
                    error("Generated loopback TLS key creation timed out")
                }
                check(process.exitValue() == 0) { log.readText() }
                val keys = KeyStore.getInstance("PKCS12").apply {
                    file.inputStream().use { load(it, password.toCharArray()) }
                }
                val trust = KeyStore.getInstance("PKCS12").apply {
                    load(null, null)
                    setCertificateEntry("fixture", keys.getCertificate("fixture"))
                }
                val keyManagers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
                    init(keys, password.toCharArray())
                }
                val trustManagers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
                    init(trust)
                }
                Triple(
                    SSLContext.getInstance("TLS").apply { init(keyManagers.keyManagers, null, null) },
                    SSLContext.getInstance("TLS").apply { init(null, trustManagers.trustManagers, null) },
                    trustManagers.trustManagers.filterIsInstance<X509TrustManager>().single(),
                )
            } finally {
                directory.deleteRecursively()
            }
        }
    }
}
